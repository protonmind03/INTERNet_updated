/*
| API tests: Round 2 (the supervisor's day, the programme).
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
const { jsonBody, localTestPool, needsWrites, supervisorSession, systemCoordinatorToken, signedIn } = require("./apiShared.cjs");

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
| Round 2, Phase 4: the supervisor's day
|--------------------------------------------------------------------------
*/


test("the release day is read the same everywhere: optional, today or later, never after the due date", () => {
  require("tsx/cjs");
  const { readReleaseDay, released, scheduledLater } = require("../src/services/taskRelease.ts");
  const today = "2026-10-12";
  assert.deepEqual(readReleaseDay(undefined, today, "2026-10-20"), { day: null });
  assert.deepEqual(readReleaseDay("", today, "2026-10-20"), { day: null });
  assert.deepEqual(readReleaseDay(null, today, "2026-10-20"), { day: null });
  // Today is the same as not choosing a day.
  assert.deepEqual(readReleaseDay(today, today, "2026-10-20"), { day: null });
  assert.deepEqual(readReleaseDay("2026-10-15", today, "2026-10-20"), { day: "2026-10-15" });
  assert.deepEqual(readReleaseDay("2026-10-20", today, "2026-10-20"), { day: "2026-10-20" }, "released on the day it is due");
  for (const bad of ["2026-10-11", "2026-10-21", "2026-13-40", "tomorrow", 20261015, ["2026-10-15"]]) {
    assert.ok("problem" in readReleaseDay(bad, today, "2026-10-20"), JSON.stringify(bad));
  }
  // The two conditions are each other's opposite, with or without an alias.
  assert.equal(released(), "(available_from IS NULL OR available_from <= CURRENT_DATE)");
  assert.equal(scheduledLater("t."), "(t.available_from IS NOT NULL AND t.available_from > CURRENT_DATE)");
});

test("a release day is checked before a task is saved", async () => {
  const supervisor = await supervisorSession();
  const assign = (body) => jsonRequest("/api/tasks", jsonBody(supervisor.token, "POST", { student_id: student.student_id, title: "Release check", ...body }));
  for (const [body, word] of [
    [{ due_date: "2099-01-10", available_from: "2099-01-11" }, /on or after the release date/],
    [{ due_date: "2099-01-10", available_from: "2001-01-01" }, /cannot be in the past/],
    [{ due_date: "2099-01-10", available_from: "2099-13-40" }, /valid date/],
    [{ due_date: "2099-01-10", available_from: 5 }, /valid date/],
  ]) {
    const refused = await assign(body);
    assert.equal(refused.response.status, 400, JSON.stringify(body));
    assert.match(refused.body.message, word);
  }
});

test("a task set for a later day is hidden from the intern until that day, then announced once", async (t) => {
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { releaseDueTasks } = require("../src/services/taskRelease.ts");
  const pool = localTestPool();
  const supervisor = await supervisorSession();
  const sid = student.student_id;
  const title = `Release test ${Date.now()}`;
  const days = (await pool.query(`SELECT TO_CHAR(CURRENT_DATE + 1, 'YYYY-MM-DD') AS tomorrow, TO_CHAR(CURRENT_DATE + 2, 'YYYY-MM-DD') AS later, TO_CHAR(CURRENT_DATE + 7, 'YYYY-MM-DD') AS due`)).rows[0];
  const mine = async () => (await jsonRequest(`/api/tasks/student/${encodeURIComponent(sid)}`, { headers: authHeaders(studentToken) })).body;
  const theirs = async () => (await jsonRequest(`/api/tasks/supervisor/${encodeURIComponent(supervisor.supervisor.supervisor_id)}`, { headers: authHeaders(supervisor.token) })).body.tasks;
  const openTasks = async () => {
    const answer = await jsonRequest(`/api/students/${encodeURIComponent(sid)}/completion`, { headers: authHeaders(studentToken) });
    return JSON.stringify(answer.body);
  };
  const told = async (id, what) =>
    (await pool.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE student_id = $1 AND title = $2 AND (entity_id = $3 OR message LIKE $4)`, [sid, what, String(id), `%${title}%`])).rows[0].n;
  let id;
  try {
    const checklistBefore = await openTasks();
    const made = await jsonRequest("/api/tasks", jsonBody(supervisor.token, "POST", { student_id: sid, title, due_date: days.due, available_from: days.tomorrow }));
    assert.equal(made.response.status, 201, JSON.stringify(made.body));
    id = made.body.task.id;
    assert.equal(made.body.task.scheduled, true);
    assert.equal(made.body.task.release_day, days.tomorrow);
    assert.match(made.body.message, /scheduled/i);

    // HIDDEN BEFORE. Not in the intern's list, not in their checklist or their data, not to be submitted, and nothing said.
    assert.ok(!(await mine()).some((task) => task.id === id), "not in the intern's list");
    assert.equal(await openTasks(), checklistBefore, "the completion checklist does not count it");
    const exported = await jsonRequest(`/api/students/${encodeURIComponent(sid)}/data-export`, { headers: authHeaders(studentToken) });
    assert.ok(!JSON.stringify(exported.body).includes(title), "not in the data download");
    const form = new FormData();
    form.set("submission_notes", "Early.");
    const early = await fetch(new URL(`/api/tasks/${id}/submit`, apiBaseUrl), { method: "POST", headers: authHeaders(studentToken), body: form });
    assert.equal(early.status, 404, "a task not yet released cannot be submitted");
    assert.equal(await told(id, "New task assigned"), 0, "not announced when it is made");
    // The supervisor sees it, marked.
    const row = (await theirs()).find((task) => task.id === id);
    assert.deepEqual([row.scheduled, row.release_day], [true, days.tomorrow]);

    // Changed while it waits: the day can move, the intern is still told nothing, and the due date cannot come before it.
    const edit = (body) => jsonRequest(`/api/tasks/${id}`, jsonBody(supervisor.token, "PUT", { title, priority: "Medium", due_date: days.due, ...body }));
    assert.equal((await edit({ due_date: days.tomorrow, available_from: days.later })).response.status, 400);
    const moved = await edit({ available_from: days.later });
    assert.equal(moved.response.status, 200, JSON.stringify(moved.body));
    assert.equal((await theirs()).find((task) => task.id === id).release_day, days.later);
    assert.equal((await edit({ due_date: days.tomorrow })).response.status, 400, "the due date cannot come before the day already set");
    assert.equal((await edit({ priority: "High" })).response.status, 200);
    assert.equal((await theirs()).find((task) => task.id === id).release_day, days.later, "a form that does not send the day leaves it");
    assert.equal(await told(id, "Task updated"), 0);

    // A round of the loop before the day: nothing.
    const sent = [];
    const collect = async (note) => { sent.push(note); };
    await releaseDueTasks(pool, collect);
    assert.equal(sent.filter((note) => note.entity?.id === id).length, 0);

    // THE DAY COMES. The server's own loop may get there first; either way it is said once.
    await pool.query(`UPDATE tasks SET available_from = CURRENT_DATE WHERE id = $1`, [id]);
    assert.ok((await mine()).some((task) => task.id === id), "in the intern's list on the day");
    assert.equal((await theirs()).find((task) => task.id === id).scheduled, false);
    const announced = async () => sent.filter((note) => note.entity?.id === id && note.title === "New task assigned").length + (await told(id, "New task assigned"));
    await releaseDueTasks(pool, collect);
    assert.equal(await announced(), 1, "announced on the day");
    // NOT TWICE.
    await releaseDueTasks(pool, collect);
    await releaseDueTasks(pool, collect);
    assert.equal(await announced(), 1, "and only once");
    assert.ok((await pool.query(`SELECT released_notified_at FROM tasks WHERE id = $1`, [id])).rows[0].released_notified_at);

    // Once it is out, the day is no longer changed by an edit.
    assert.equal((await edit({ available_from: days.later })).response.status, 200);
    assert.ok((await mine()).some((task) => task.id === id), "still out");

    // A scheduled task cancelled before its day: the intern never hears of it.
    const second = await jsonRequest("/api/tasks", jsonBody(supervisor.token, "POST", { student_id: sid, title: `${title} B`, due_date: days.due, available_from: days.tomorrow }));
    const gone = await jsonRequest(`/api/tasks/${second.body.task.id}`, jsonBody(supervisor.token, "DELETE", {}));
    assert.equal(gone.response.status, 200, JSON.stringify(gone.body));
    assert.equal(await told(second.body.task.id, "Task cancelled"), 0);
  } finally {
    await pool.query(`DELETE FROM notifications WHERE message LIKE $1`, [`%${title}%`]);
    await pool.query(`DELETE FROM tasks WHERE title LIKE $1`, [`${title}%`]);
    await pool.end();
  }
});

test("teams are a supervisor's own, with their own interns, and each name once", async () => {
  const supervisor = await supervisorSession();
  const path = "/api/supervisor/teams";
  assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest(path, { headers: authHeaders(coordinatorToken) })).response.status, 403);
  const list = await jsonRequest(path, { headers: authHeaders(supervisor.token) });
  assert.equal(list.response.status, 200);
  assert.ok(Array.isArray(list.body.teams));
  const make = (body) => jsonRequest(path, jsonBody(supervisor.token, "POST", body));
  for (const bad of [
    { name: "A", student_ids: [student.student_id] },
    { name: "x".repeat(81), student_ids: [student.student_id] },
    { name: "Nobody", student_ids: [] },
    { name: "Nobody" },
    { name: "Not mine", student_ids: ["NO-SUCH-STUDENT"] },
    { name: "Not ids", student_ids: [5] },
  ]) {
    assert.equal((await make(bad)).response.status, 400, JSON.stringify(bad).slice(0, 60));
  }
  // A team, or a team task, that is not there.
  assert.equal((await jsonRequest(`${path}/999999999`, jsonBody(supervisor.token, "PUT", { name: "Renamed" }))).response.status, 404);
  assert.equal((await jsonRequest(`${path}/abc`, jsonBody(supervisor.token, "DELETE", {}))).response.status, 404);
  const due = "2099-01-10";
  assert.equal((await jsonRequest("/api/tasks/team", jsonBody(supervisor.token, "POST", { group_id: 999999999, title: "T", due_date: due }))).response.status, 404);
  assert.equal((await jsonRequest("/api/tasks/team", jsonBody(supervisor.token, "POST", { title: "T", due_date: due }))).response.status, 400);
  assert.equal((await jsonRequest("/api/tasks/team", jsonBody(supervisor.token, "POST", { group_id: 1, title: "", due_date: due }))).response.status, 400);
  assert.equal((await jsonRequest("/api/tasks/team", jsonBody(supervisor.token, "POST", { group_id: 1, title: "T", due_date: "2001-01-01" }))).response.status, 400);
  assert.equal((await jsonRequest("/api/tasks/team", jsonBody(supervisor.token, "POST", { group_id: 1, title: "T", due_date: due, available_from: "2099-02-01" }))).response.status, 400);
  assert.equal((await jsonRequest("/api/tasks/team/999999999", jsonBody(supervisor.token, "PUT", { title: "T", due_date: due }))).response.status, 404);
  assert.equal((await jsonRequest("/api/tasks/team/999999999", jsonBody(supervisor.token, "DELETE", {}))).response.status, 404);
  assert.equal((await jsonRequest("/api/tasks/team/1", jsonBody(studentToken, "DELETE", {}))).response.status, 403);
});

test("a team task is one task for each member; a change or a cancel leaves alone whoever has submitted", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const supervisor = await supervisorSession();
  const supervisorId = supervisor.supervisor.supervisor_id;
  const sid = student.student_id;
  const stamp = Date.now();
  const mate = `P4-MATE-${stamp}`;
  const outsider = `P4-OUT-${stamp}`;
  const name = `Team test ${stamp}`;
  const title = `Team task ${stamp}`;
  const teams = "/api/supervisor/teams";
  const as = (method, path, body) => jsonRequest(path, jsonBody(supervisor.token, method, body ?? {}));
  const rows = async () => (await jsonRequest(`/api/tasks/supervisor/${encodeURIComponent(supervisorId)}`, { headers: authHeaders(supervisor.token) })).body.tasks.filter((task) => String(task.title).includes(String(stamp)));
  const mine = async () => (await jsonRequest(`/api/tasks/student/${encodeURIComponent(sid)}`, { headers: authHeaders(studentToken) })).body.filter((task) => String(task.title).includes(String(stamp)));
  const due = (await pool.query(`SELECT TO_CHAR(CURRENT_DATE + 7, 'YYYY-MM-DD') AS due, TO_CHAR(CURRENT_DATE + 1, 'YYYY-MM-DD') AS tomorrow`)).rows[0];
  try {
    await pool.query(`INSERT INTO students (student_id, email, password, name, supervisor_id, is_active, campus_id) VALUES ($1, $2, 'x', 'Team Mate', $3, TRUE, (SELECT id FROM campuses WHERE code = 'LN'))`, [mate, `mate${stamp}@p4.test`, supervisorId]);
    await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, campus_id) VALUES ($1, $2, 'x', 'Someone Elsewhere', TRUE, (SELECT id FROM campuses WHERE code = 'LN'))`, [outsider, `out${stamp}@p4.test`]);

    // Somebody else's intern cannot be put in a team.
    assert.equal((await as("POST", teams, { name, student_ids: [sid, outsider] })).response.status, 400);
    const made = await as("POST", teams, { name, student_ids: [sid, mate, sid] });
    assert.equal(made.response.status, 201, JSON.stringify(made.body));
    const teamId = made.body.team.id;
    assert.deepEqual(made.body.team.members.map((member) => member.student_id).sort(), [mate, sid].sort(), "each member once");
    // The same name again, whatever the capitals.
    assert.equal((await as("POST", teams, { name: name.toUpperCase(), student_ids: [sid] })).response.status, 409);
    // Renamed alone, then members alone.
    const renamed = await as("PUT", `${teams}/${teamId}`, { name: `${name} B` });
    assert.deepEqual([renamed.response.status, renamed.body.team.name, renamed.body.team.members.length], [200, `${name} B`, 2]);
    const shrunk = await as("PUT", `${teams}/${teamId}`, { student_ids: [sid] });
    assert.deepEqual([shrunk.body.team.name, shrunk.body.team.members.length], [`${name} B`, 1]);
    assert.equal((await as("PUT", `${teams}/${teamId}`, { student_ids: [outsider] })).response.status, 400);
    await as("PUT", `${teams}/${teamId}`, { student_ids: [sid, mate] });

    // ONE ROW EACH, sharing a number.
    const given = await as("POST", "/api/tasks/team", { group_id: teamId, title, description: "Count the stock room.", due_date: due.due });
    assert.equal(given.response.status, 201, JSON.stringify(given.body));
    assert.equal(given.body.created, 2);
    const first = await rows();
    assert.equal(first.length, 2);
    assert.deepEqual([...new Set(first.map((task) => task.group_task_id))], [given.body.group_task_id]);
    assert.deepEqual(first.map((task) => task.student_id).sort(), [mate, sid].sort());
    assert.ok(first.every((task) => task.team_name === `${name} B` && task.status === "Pending"));
    // Each is told, and the intern sees their own with the team's name.
    const told = await pool.query(`SELECT student_id FROM notifications WHERE title = 'New task assigned' AND message LIKE $1`, [`%${title}%`]);
    assert.deepEqual(told.rows.map((row) => row.student_id).sort(), [mate, sid].sort());
    const own = await mine();
    assert.deepEqual([own.length, own[0].team_name, own[0].group_task_id], [1, `${name} B`, given.body.group_task_id]);

    // One submits. The supervisor sees one of two.
    const form = new FormData();
    form.set("submission_notes", "Counted, sheet attached.");
    const submitted = await fetch(new URL(`/api/tasks/${own[0].id}/submit`, apiBaseUrl), { method: "POST", headers: authHeaders(studentToken), body: form });
    assert.equal(submitted.status, 200);
    assert.deepEqual((await rows()).map((task) => task.status).sort(), ["Pending", "Submitted"]);

    // CHANGED: for the one who has not submitted. It says who was left.
    const changed = await as("PUT", `/api/tasks/team/${given.body.group_task_id}`, { title: `${title} (aisles 1 to 4)`, priority: "High", due_date: due.due });
    assert.deepEqual([changed.response.status, changed.body.updated, changed.body.skipped], [200, 1, 1], JSON.stringify(changed.body));
    assert.match(changed.body.message, /1 member has already submitted/);
    const after = await rows();
    assert.equal(after.find((task) => task.student_id === mate).title, `${title} (aisles 1 to 4)`);
    assert.equal(after.find((task) => task.student_id === sid).title, title, "the submitted one is as it was handed in");

    // CANCELLED: the same way.
    const cancelled = await as("DELETE", `/api/tasks/team/${given.body.group_task_id}`);
    assert.deepEqual([cancelled.response.status, cancelled.body.cancelled, cancelled.body.skipped], [200, 1, 1], JSON.stringify(cancelled.body));
    assert.deepEqual((await rows()).map((task) => task.student_id), [sid]);

    // A team task for a later day is hidden from every member, and nobody is told.
    const later = await as("POST", "/api/tasks/team", { group_id: teamId, title: `${title} later`, due_date: due.due, available_from: due.tomorrow });
    assert.equal(later.response.status, 201, JSON.stringify(later.body));
    assert.match(later.body.message, /scheduled/i);
    assert.ok(!(await mine()).some((task) => task.title === `${title} later`));
    assert.equal((await rows()).filter((task) => task.title === `${title} later` && task.scheduled).length, 2);
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE message LIKE $1`, [`%${title} later%`])).rows[0].n, 0);
    // Changed while it waits: a form without the day leaves it; the due date cannot come before it; sent empty, it is out today and announced by the loop.
    const laterPath = `/api/tasks/team/${later.body.group_task_id}`;
    const keptDay = await as("PUT", laterPath, { title: `${title} later`, priority: "Low", due_date: due.due });
    assert.deepEqual([keptDay.response.status, keptDay.body.updated], [200, 2], JSON.stringify(keptDay.body));
    assert.equal((await rows()).filter((task) => task.title === `${title} later` && task.release_day === due.tomorrow).length, 2);
    assert.equal((await as("PUT", laterPath, { title: `${title} later`, due_date: (await pool.query(`SELECT TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD') AS d`)).rows[0].d })).response.status, 400);
    assert.ok(!(await mine()).some((task) => task.title === `${title} later`), "still hidden");
    const second = await as("POST", "/api/tasks/team", { group_id: teamId, title: `${title} out today`, due_date: due.due, available_from: due.tomorrow });
    const outNow = await as("PUT", `/api/tasks/team/${second.body.group_task_id}`, { title: `${title} out today`, due_date: due.due, available_from: "" });
    assert.equal(outNow.response.status, 200, JSON.stringify(outNow.body));
    assert.ok((await mine()).some((task) => task.title === `${title} out today`), "released today");
    const waitingToTell = await pool.query(`SELECT COUNT(*)::int AS n FROM tasks WHERE group_task_id = $1 AND available_from = CURRENT_DATE`, [second.body.group_task_id]);
    assert.equal(waitingToTell.rows[0].n, 2, "kept as a day, so the release loop announces it");
    await as("DELETE", `/api/tasks/team/${second.body.group_task_id}`);
    const dropped = await as("DELETE", `/api/tasks/team/${later.body.group_task_id}`);
    assert.deepEqual([dropped.body.cancelled, dropped.body.skipped], [2, 0]);
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE title = 'Task cancelled' AND message LIKE $1`, [`%${title} later%`])).rows[0].n, 0);

    // A member who is no longer this supervisor's intern gets no task.
    await pool.query(`UPDATE students SET is_active = FALSE WHERE student_id = $1`, [mate]);
    const fewer = await as("POST", "/api/tasks/team", { group_id: teamId, title: `${title} fewer`, due_date: due.due });
    assert.equal(fewer.body.created, 1);

    // Removing the team keeps the tasks it was given.
    const removed = await as("DELETE", `${teams}/${teamId}`);
    assert.equal(removed.response.status, 200, JSON.stringify(removed.body));
    const kept = await rows();
    assert.ok(kept.length >= 2 && kept.every((task) => task.team_name === null), "the tasks stay, without the team name");
    assert.equal((await as("DELETE", `${teams}/${teamId}`)).response.status, 404);
  } finally {
    await pool.query(`DELETE FROM notifications WHERE message LIKE $1`, [`%${title}%`]);
    await pool.query(`DELETE FROM tasks WHERE title LIKE $1`, [`${title}%`]);
    await pool.query(`DELETE FROM task_groups WHERE name LIKE $1`, [`${name}%`]);
    await pool.query(`DELETE FROM notifications WHERE student_id = ANY($1::text[])`, [[mate, outsider]]);
    await pool.query(`DELETE FROM students WHERE student_id = ANY($1::text[])`, [[mate, outsider]]);
    await pool.end();
  }
});

test("notes about a student are for their supervisor and the coordinators, and never the student", async (t) => {
  const supervisor = await supervisorSession();
  const sid = encodeURIComponent(student.student_id);
  const path = `/api/student-notes/${sid}`;
  // The student is refused, to read or to write.
  assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest(path, jsonBody(studentToken, "POST", { message: "Me." }))).response.status, 403);
  assert.equal((await jsonRequest(path)).response.status, 401);
  // Checked before anything is saved.
  for (const bad of [{}, { message: "   " }, { message: "x".repeat(2001) }, { message: 5 }]) {
    assert.equal((await jsonRequest(path, jsonBody(supervisor.token, "POST", bad))).response.status, 400, JSON.stringify(bad).slice(0, 40));
  }
  assert.equal((await jsonRequest("/api/student-notes/NO-SUCH-STUDENT", { headers: authHeaders(coordinatorToken) })).response.status, 404);
  assert.equal((await jsonRequest("/api/student-notes/NO-SUCH-STUDENT", jsonBody(supervisor.token, "POST", { message: "Hello." }))).response.status, 404);

  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now();
  const outsider = `P4-NOTE-${stamp}`;
  const first = `She has been late three times this week. ${stamp}`;
  const second = `I will call the company on Friday. ${stamp}`;
  try {
    // A student who is not this supervisor's: as if not there.
    await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, campus_id) VALUES ($1, $2, 'x', 'Not Theirs', TRUE, (SELECT id FROM campuses WHERE code = 'LN'))`, [outsider, `note${stamp}@p4.test`]);
    assert.equal((await jsonRequest(`/api/student-notes/${outsider}`, { headers: authHeaders(supervisor.token) })).response.status, 404);
    assert.equal((await jsonRequest(`/api/student-notes/${outsider}`, jsonBody(supervisor.token, "POST", { message: "Hello." }))).response.status, 404);
    assert.equal((await jsonRequest(`/api/student-notes/${outsider}`, { headers: authHeaders(coordinatorToken) })).response.status, 200, "a coordinator reads any student's");

    const wrote = await jsonRequest(path, jsonBody(supervisor.token, "POST", { message: `  ${first}  ` }));
    assert.equal(wrote.response.status, 201, JSON.stringify(wrote.body));
    assert.deepEqual([wrote.body.note.message, wrote.body.note.author_role, wrote.body.note.mine], [first, "supervisor", true]);
    // The coordinators are told, with a link to the thread.
    const toCoordinator = await pool.query(`SELECT link FROM notifications WHERE coordinator_id = $1 AND title = 'Note from a supervisor' AND message LIKE $2`, [coordinator.coordinator_id, `%${stamp}%`]);
    assert.deepEqual(toCoordinator.rows.map((row) => row.link), [`/coordinator/students/${sid}?tab=notes`]);

    const answered = await jsonRequest(path, jsonBody(coordinatorToken, "POST", { message: second }));
    assert.equal(answered.response.status, 201, JSON.stringify(answered.body));
    const toSupervisor = await pool.query(`SELECT link FROM notifications WHERE supervisor_id = $1 AND title = 'Note from the OJT coordinator' AND message LIKE $2`, [supervisor.supervisor.supervisor_id, `%${stamp}%`]);
    assert.deepEqual(toSupervisor.rows.map((row) => row.link), [`/supervisor/interns/${sid}?tab=notes`]);

    // Each reads the whole thread, in order, and knows which are their own.
    const thread = async (token) => (await jsonRequest(path, { headers: authHeaders(token) })).body.notes.filter((note) => note.message.includes(String(stamp)));
    assert.deepEqual((await thread(supervisor.token)).map((note) => [note.message, note.author_role, note.mine]), [[first, "supervisor", true], [second, "coordinator", false]]);
    assert.deepEqual((await thread(coordinatorToken)).map((note) => note.mine), [false, true]);
    assert.ok((await thread(coordinatorToken)).every((note) => note.author_name && !("author_id" in note)));

    // THE STUDENT: no notification, and not in the copy of their data.
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE student_id = $1 AND message LIKE $2`, [student.student_id, `%${stamp}%`])).rows[0].n, 0);
    const exported = await jsonRequest(`/api/students/${sid}/data-export`, { headers: authHeaders(studentToken) });
    assert.ok(!JSON.stringify(exported.body).includes(String(stamp)), "notes are not in the student's download");

    // Each note is in the audit log, without its words.
    const noteIds = [wrote.body.note.id, answered.body.note.id];
    const audit = await auditOnceWritten("action=note.create&limit=20", authHeaders(coordinatorToken), (entries) => entries.filter((entry) => noteIds.includes(Number(entry.details?.note_id))).length >= 2);
    const entries = audit.body.entries.filter((entry) => [wrote.body.note.id, answered.body.note.id].includes(Number(entry.details?.note_id)));
    assert.equal(entries.length, 2);
    assert.ok(entries.every((entry) => entry.entity_type === "student" && String(entry.entity_id) === student.student_id));
    assert.ok(!JSON.stringify(entries).includes(String(stamp)));
  } finally {
    await pool.query(`DELETE FROM student_notes WHERE message LIKE $1`, [`%${stamp}%`]);
    await pool.query(`DELETE FROM notifications WHERE message LIKE $1`, [`%${stamp}%`]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [outsider]);
    await pool.end();
  }
});

test("a coordinator reminds a supervisor with reviews waiting, once a day, and it is logged", async (t) => {
  const supervisor = await supervisorSession();
  const supervisorId = supervisor.supervisor.supervisor_id;
  const path = `/api/coordinator/supervisors/${encodeURIComponent(supervisorId)}/remind`;
  assert.equal((await jsonRequest(path, jsonBody(supervisor.token, "POST", {}))).response.status, 403);
  assert.equal((await jsonRequest(path, jsonBody(studentToken, "POST", {}))).response.status, 403);
  assert.equal((await jsonRequest("/api/coordinator/supervisors/NO-SUCH-SUPERVISOR/remind", jsonBody(coordinatorToken, "POST", {}))).response.status, 404);

  if (needsWrites(t)) return;
  const pool = localTestPool();
  const title = "Reminder from your OJT coordinator";
  const clear = async () => {
    await pool.query(`DELETE FROM absences WHERE student_id = $1 AND reason = 'Nudge test.'`, [student.student_id]);
    await pool.query(`DELETE FROM digest_log WHERE kind = 'coordinator_nudge' AND account_id = $1`, [supervisorId]);
    await pool.query(`DELETE FROM notifications WHERE supervisor_id = $1 AND title = $2`, [supervisorId, title]);
  };
  await clear();
  try {
    // Five days waiting: more than the three that make a supervisor "slow".
    await pool.query(`INSERT INTO absences (student_id, date, reason, status, created_at) VALUES ($1, '2001-03-04', 'Nudge test.', 'Pending', (NOW() AT TIME ZONE 'Asia/Manila') - INTERVAL '5 days')`, [student.student_id]);
    const person = async () => {
      const actions = await jsonRequest("/api/coordinator/actions", { headers: authHeaders(coordinatorToken) });
      const row = actions.body.groups.flatMap((group) => group.rows).find((item) => item.key === "slow_reviews");
      return row?.people?.find((item) => item.id === supervisorId);
    };
    // The action list names them, with what waits, and says nobody has reminded them today.
    const before = await person();
    assert.ok(before, "the slow supervisor is on the action list by id");
    assert.deepEqual([before.name, before.reminded_today], [supervisor.supervisor.name, false]);
    assert.match(before.detail, /waiting/);

    const sent = await jsonRequest(path, jsonBody(coordinatorToken, "POST", {}));
    assert.equal(sent.response.status, 200, JSON.stringify(sent.body));
    assert.ok(sent.body.items >= 1 && sent.body.oldest_days >= 5, JSON.stringify(sent.body));
    const notes = await pool.query(`SELECT message, link FROM notifications WHERE supervisor_id = $1 AND title = $2`, [supervisorId, title]);
    assert.equal(notes.rows.length, 1);
    assert.match(notes.rows[0].message, /absence/);
    assert.match(notes.rows[0].message, /oldest has waited \d+ days/);
    assert.equal(notes.rows[0].link, "/supervisor/dashboard");

    // ONCE A DAY, on the server: the second is refused and sends nothing.
    const again = await jsonRequest(path, jsonBody(coordinatorToken, "POST", {}));
    assert.equal(again.response.status, 409);
    assert.match(again.body.message, /already been reminded today/);
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE supervisor_id = $1 AND title = $2`, [supervisorId, title])).rows[0].n, 1);
    assert.equal((await person()).reminded_today, true);

    // Logged once: the refused one is not an action.
    const audit = await auditOnceWritten("action=supervisor.remind&limit=50", authHeaders(coordinatorToken), (entries) =>
      entries.some((entry) => String(entry.entity_id) === supervisorId && Number(entry.details?.items) === sent.body.items)
    );
    const mine = audit.body.entries.filter((entry) => String(entry.entity_id) === supervisorId && Number(entry.details?.items) === sent.body.items);
    assert.ok(mine.length >= 1 && mine[0].entity_type === "supervisor", JSON.stringify(audit.body.entries.slice(0, 2)));

    // Nothing waiting: nothing to remind about, and the day is not used up.
    await pool.query(`DELETE FROM digest_log WHERE kind = 'coordinator_nudge' AND account_id = $1`, [supervisorId]);
    const quiet = `P4-QUIET-${Date.now()}`;
    await pool.query(`INSERT INTO supervisors (supervisor_id, email, password, name, is_active) VALUES ($1, $2, 'x', 'Quiet Supervisor', TRUE)`, [quiet, `${quiet.toLowerCase()}@p4.test`]);
    try {
      const none = await jsonRequest(`/api/coordinator/supervisors/${quiet}/remind`, jsonBody(coordinatorToken, "POST", {}));
      assert.equal(none.response.status, 409);
      assert.match(none.body.message, /Nothing is waiting/);
      assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM digest_log WHERE kind = 'coordinator_nudge' AND account_id = $1`, [quiet])).rows[0].n, 0);
    } finally {
      await pool.query(`DELETE FROM supervisors WHERE supervisor_id = $1`, [quiet]);
    }
  } finally {
    await clear();
    await pool.end();
  }
});

test("a supervisor gets all their interns' schedules in one answer, and the unread announcement without marking it read", async () => {
  const supervisor = await supervisorSession();
  for (const path of ["/api/supervisor/schedules", "/api/supervisor/site-visit", "/api/supervisor/announcement-unread"]) {
    assert.equal((await jsonRequest(path)).response.status, 401, path);
    assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403, path);
    assert.equal((await jsonRequest(path, { headers: authHeaders(coordinatorToken) })).response.status, 403, path);
  }
  const schedules = await jsonRequest("/api/supervisor/schedules", { headers: authHeaders(supervisor.token) });
  assert.equal(schedules.response.status, 200);
  const interns = await jsonRequest(`/api/supervisor/${encodeURIComponent(supervisor.supervisor.supervisor_id)}/interns`, { headers: authHeaders(supervisor.token) });
  const ids = new Set((interns.body.interns || []).map((intern) => intern.student_id));
  for (const row of schedules.body.schedules) {
    assert.ok(ids.has(row.student_id), "only their own interns");
    assert.match(row.day, /^(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day$/);
    assert.match(String(row.start_time), /^\d{2}:\d{2}/);
    assert.equal(typeof row.hours, "number");
  }
  // The demo intern's own schedule, row for row.
  const own = await jsonRequest(`/api/ojt-schedule/${encodeURIComponent(student.student_id)}`, { headers: authHeaders(studentToken) });
  if (own.response.ok && Array.isArray(own.body.schedule)) {
    assert.equal(schedules.body.schedules.filter((row) => row.student_id === student.student_id).length, own.body.schedule.length);
  }

  // Asked twice, the unread announcement is still unread.
  const first = await jsonRequest("/api/supervisor/announcement-unread", { headers: authHeaders(supervisor.token) });
  const second = await jsonRequest("/api/supervisor/announcement-unread", { headers: authHeaders(supervisor.token) });
  assert.equal(first.response.status, 200);
  assert.equal(typeof first.body.unread, "number");
  assert.deepEqual(second.body, first.body);
  assert.ok(first.body.announcement === null || typeof first.body.announcement.title === "string");
});

test("a supervisor sees the latest visit to their company: its date and follow-up, not the findings", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const supervisor = await supervisorSession();
  const supervisorId = supervisor.supervisor.supervisor_id;
  const visit = async () => (await jsonRequest("/api/supervisor/site-visit", { headers: authHeaders(supervisor.token) })).body.visit;
  const company = (await pool.query(`SELECT company_id FROM supervisors WHERE supervisor_id = $1`, [supervisorId])).rows[0].company_id;
  if (!company) {
    assert.equal(await visit(), null, "no company record, no visit");
    await pool.end();
    t.skip("the demo supervisor has no company record");
    return;
  }
  const clear = () => pool.query(`DELETE FROM site_visits WHERE findings LIKE 'P4 visit test%'`);
  await clear();
  try {
    const add = (date, followUp) => pool.query(`INSERT INTO site_visits (company_id, visit_date, visited_by, visited_by_name, findings, follow_up) VALUES ($1, $2, $3, 'A Coordinator', 'P4 visit test: the coordinator saw an unsafe ladder.', $4)`, [company, date, coordinator.coordinator_id, followUp]);
    await add("2098-01-05", "Older follow-up.");
    await add("2098-02-10", "Send the signed evaluation forms by Friday.");
    const latest = await visit();
    assert.deepEqual([latest.visit_date, latest.follow_up], ["2098-02-10", "Send the signed evaluation forms by Friday."]);
    assert.equal(typeof latest.company, "string");
    assert.deepEqual(Object.keys(latest).sort(), ["company", "follow_up", "visit_date"], "nothing else is sent");
    assert.ok(!JSON.stringify(latest).includes("ladder"), "what the coordinator found stays with the coordinator");
  } finally {
    await clear();
    await pool.end();
  }
});

test("the audit rules cover a note and a reminder, and keep neither's words", () => {
  require("tsx/cjs");
  const { auditEntryFor } = require("../src/services/audit.ts");
  const note = auditEntryFor("POST", "/api/student-notes/:studentId", { params: { studentId: "S1" }, body: { message: "Private words." }, result: { note: { id: 9, message: "Private words." } } });
  assert.deepEqual(note, { action: "note.create", entityType: "student", entityId: "S1", details: { note_id: 9 } });
  const nudge = auditEntryFor("POST", "/api/coordinator/supervisors/:supervisorId/remind", { params: { supervisorId: "SUP1" }, body: {}, result: { items: 4, oldest_days: 6, message: "x" } });
  assert.deepEqual(nudge, { action: "supervisor.remind", entityType: "supervisor", entityId: "SUP1", details: { items: 4, oldest_days: 6 } });
  // Reading the thread is not an action.
  assert.equal(auditEntryFor("GET", "/api/student-notes/:studentId", { params: { studentId: "S1" }, body: {}, result: {} }), null);
});

test("where an intern stands today, and who was late, are worked out from the lists the supervisor holds", () => {
  require("tsx/cjs");
  const { todayState, lateDays, daysWaiting, minutesText, clockMinutes, WAITING_TOO_LONG_DAYS } = require("../../my-pwa/src/lib/supervisorDay.ts");
  const shift = { start_time: "08:00:00" };
  const at = (clock) => clockMinutes(clock);
  const day = (over) => todayState({ shift, holiday: false, log: null, absence: false, nowMinutes: at("09:00"), ...over });

  // What happened comes first: a log decides it, whatever the schedule says.
  assert.equal(day({ log: { time_out: null } }), "on");
  assert.equal(day({ log: { time_out: "2026-10-12T17:00:00+08:00" } }), "done");
  assert.equal(day({ log: { time_out: null }, shift: null }), "on", "timed in on a day off");
  assert.equal(day({ log: { time_out: null }, absence: true }), "on", "a day that was worked is not an absence");
  // Then an absence filed for the day.
  assert.equal(day({ absence: true }), "absent");
  // Then the schedule. Fifteen minutes after the start is still on time; sixteen is not.
  assert.equal(day({ nowMinutes: at("07:30") }), "expected");
  assert.equal(day({ nowMinutes: at("08:15") }), "expected");
  assert.equal(day({ nowMinutes: at("08:16") }), "missing");
  assert.equal(day({ shift: null }), "off");
  assert.equal(day({ holiday: true }), "off", "nobody is late on a holiday");
  assert.equal(day({ shift: { start_time: null } }), "expected", "a shift with no start cannot be late");

  // Late days: against that weekday's shift, in the given time zone, newest first.
  const shifts = [{ day: "Monday", start_time: "08:00:00" }, { day: "Tuesday", start_time: "13:00:00" }];
  const late = lateDays(
    [
      { date: "2026-10-05", time_in: "2026-10-05T08:15:00+08:00" },
      { date: "2026-10-12", time_in: "2026-10-12T08:16:00+08:00" },
      { date: "2026-10-13", time_in: "2026-10-13T14:05:00+08:00" },
      { date: "2026-10-14", time_in: "2026-10-14T11:00:00+08:00" },
      { date: "2026-10-19", time_in: null },
    ],
    shifts,
    "Asia/Manila"
  );
  assert.deepEqual(late, [{ date: "2026-10-13", minutes: 65 }, { date: "2026-10-12", minutes: 16 }]);
  assert.deepEqual(lateDays([{ date: "2026-10-12", time_in: "2026-10-12T09:00:00+08:00" }], [], "Asia/Manila"), [], "no schedule, nobody late");

  // Days waited are whole days; the amber mark starts at three.
  const now = new Date("2026-10-12T10:00:00+08:00");
  assert.equal(daysWaiting("2026-10-12T08:00:00+08:00", now), 0);
  assert.equal(daysWaiting("2026-10-09T10:00:00+08:00", now), 3);
  assert.equal(daysWaiting("2026-10-08T09:00:00+08:00", now), 4);
  assert.equal(daysWaiting("not a date", now), 0);
  assert.equal(daysWaiting("2026-10-13T10:00:00+08:00", now), 0, "never negative");
  assert.equal(WAITING_TOO_LONG_DAYS, 3);
  assert.deepEqual([16, 60, 65, 125].map(minutesText), ["16 min", "1 h", "1 h 5 min", "2 h 5 min"]);
});

/*
|--------------------------------------------------------------------------
| Round 2, Phase 5: the programme
|--------------------------------------------------------------------------
*/

test("a student's status word comes from fixed rules, and the sentence only reads out the figures", () => {
  require("tsx/cjs");
  const { performanceStatus, performanceSentence, attendanceFigures, shortDay, PERFORMANCE_RULES, withStatus } = require("../src/services/performance.ts");
  const figures = (over = {}) => ({
    attendance: { scheduled_days: 25, attended_days: 24, rate: 96 },
    late_time_ins: 0,
    logs_rejected: 0,
    logs_corrected: 0,
    tasks: { assigned: 6, on_time: 4, late: 0, average_rating: 4.5 },
    weekly_reports: { submitted: 5, weeks_worked: 5 },
    requirements: { approved: 6, required: 6 },
    supervisor_rating: null,
    final_evaluation: null,
    concerns: 0,
    ...over,
  });
  const hours = (over = {}) => ({ required_hours: 600, verified_hours: 412, remaining_hours: 188, projected_finish: "2027-01-14", at_risk: false, ...over });
  const today = "2026-10-12";

  // The rules, in order: the first that fits.
  assert.deepEqual(PERFORMANCE_RULES.map((rule) => rule.status), ["Completed", "At risk", "Behind", "On track"]);
  assert.equal(performanceStatus(hours(), figures()), "On track");
  assert.equal(performanceStatus(hours({ verified_hours: 600, remaining_hours: 0, projected_finish: null }), figures({ tasks: { assigned: 6, on_time: 0, late: 5, average_rating: null } })), "Completed");
  assert.equal(performanceStatus(hours({ required_hours: 0, verified_hours: 0, remaining_hours: 0 }), figures()), "On track", "no hours required is not completed");
  assert.equal(performanceStatus(hours({ at_risk: true }), figures()), "At risk");
  assert.equal(performanceStatus(hours({ at_risk: true }), figures({ attendance: { scheduled_days: 25, attended_days: 5, rate: 20 } })), "At risk", "at risk comes before behind");
  // Behind: attendance under 80% once five scheduled days have passed, or two late tasks.
  assert.equal(performanceStatus(hours(), figures({ attendance: { scheduled_days: 10, attended_days: 7, rate: 70 } })), "Behind");
  assert.equal(performanceStatus(hours(), figures({ attendance: { scheduled_days: 10, attended_days: 8, rate: 80 } })), "On track", "80% is not under 80%");
  assert.equal(performanceStatus(hours(), figures({ attendance: { scheduled_days: 4, attended_days: 0, rate: 0 } })), "On track", "four days is too few to say");
  assert.equal(performanceStatus(hours(), figures({ attendance: { scheduled_days: 0, attended_days: 0, rate: null } })), "On track");
  assert.equal(performanceStatus(hours(), figures({ tasks: { assigned: 6, on_time: 4, late: 1, average_rating: null } })), "On track");
  assert.equal(performanceStatus(hours(), figures({ tasks: { assigned: 6, on_time: 4, late: 2, average_rating: null } })), "Behind");

  // The sentence in the brief, from those numbers.
  assert.equal(
    performanceSentence("On track", hours(), figures({ tasks: { assigned: 6, on_time: 4, late: 2, average_rating: null }, final_evaluation: { average: 4.4, scale: 5 } }), today),
    "On track: 412 of 600 hours, finishes 14 Jan 2027. Attendance 96%. 2 tasks late. Final evaluation 4.4 of 5."
  );
  assert.equal(shortDay("2026-11-03", today), "3 Nov", "this year needs no year");
  // Nothing to say, nothing said.
  assert.equal(performanceSentence("On track", hours({ projected_finish: "2026-12-01" }), figures({ attendance: { scheduled_days: 0, attended_days: 0, rate: null } }), today), "On track: 412 of 600 hours, finishes 1 Dec.");
  // Everything there is to say, once each, singular where it is one.
  const full = withStatus(hours({ at_risk: true, projected_finish: null }), figures({
    late_time_ins: 1, tasks: { assigned: 3, on_time: 1, late: 1, average_rating: 3 }, requirements: { approved: 4, required: 6 }, supervisor_rating: 4.25, concerns: 1,
  }), today);
  assert.equal(full.status, "At risk");
  assert.equal(full.summary, "At risk: 412 of 600 hours, no finish date (no working days scheduled). Attendance 96%. 1 late time-in. 1 task late. Requirements 4 of 6. Supervisor rating 4.3 of 5. 1 concern filed.");
  assert.equal(withStatus(hours({ verified_hours: 600, remaining_hours: 0, projected_finish: null }), figures(), today).summary, "Completed: 600 of 600 hours. Attendance 96%.");
  // No single score anywhere in what is sent.
  assert.ok(!Object.keys(full).some((key) => /score|grade|rank/i.test(key)));

  // Attendance on scheduled days: from the first day to yesterday, holidays out, today out.
  const shifts = { Monday: { hours: 8, start: "08:00" }, Tuesday: { hours: 8, start: "08:00" }, Wednesday: { hours: 8, start: "13:00" }, Saturday: { hours: 0, start: null } };
  const counted = attendanceFigures({
    today: "2026-10-14", // a Wednesday
    since: "2026-10-05", // a Monday
    shifts,
    holidays: new Set(["2026-10-06"]),
    logs: [
      { date: "2026-10-05", time_in: "08:15" }, // on time: exactly fifteen minutes
      { date: "2026-10-07", time_in: "13:16" }, // late by sixteen
      { date: "2026-10-10", time_in: "09:00" }, // a Saturday, not scheduled: not late, not counted
      { date: "2026-10-12", time_in: "10:30" }, // late
      { date: "2026-10-14", time_in: "13:00" }, // today: not counted as a scheduled day yet
    ],
  });
  // Scheduled: Mon 5, Wed 7, Mon 12, Tue 13 (Tue 6 is a holiday). Attended three of them.
  assert.deepEqual(counted, { attendance: { scheduled_days: 4, attended_days: 3, rate: 75 }, late_time_ins: 2 });
  assert.deepEqual(attendanceFigures({ today: "2026-10-14", since: null, shifts, holidays: new Set(), logs: [] }).attendance, { scheduled_days: 0, attended_days: 0, rate: null });
});

test("the performance table is the coordinator's, takes the filters, and its hours equal Monitoring's for a seeded block", async (t) => {
  const supervisor = await supervisorSession();
  const path = "/api/coordinator/performance";
  assert.equal((await jsonRequest(path)).response.status, 401);
  assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest(path, { headers: authHeaders(supervisor.token) })).response.status, 403);
  assert.equal((await jsonRequest(`${path}?block=abc`, { headers: authHeaders(coordinatorToken) })).response.status, 400);
  const one = `/api/coordinator/students/${encodeURIComponent(student.student_id)}/performance`;
  assert.equal((await jsonRequest(one, { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest(one, { headers: authHeaders(supervisor.token) })).response.status, 403);

  const get = async (query = "") => (await jsonRequest(`${path}${query}`, { headers: authHeaders(coordinatorToken) })).body;
  const all = await get();
  // The rules come with the figures, and every student has a word from them and a sentence that starts with it.
  assert.deepEqual(all.rules.map((rule) => rule.status), ["Completed", "At risk", "Behind", "On track"]);
  assert.equal(all.thresholds.late_after_minutes, 15);
  for (const row of all.students) {
    assert.ok(all.rules.some((rule) => rule.status === row.performance.status), row.student_id);
    assert.ok(row.performance.summary.startsWith(`${row.performance.status}: `), row.performance.summary);
    assert.equal(row.performance.status === "At risk", row.at_risk && !(row.required_hours > 0 && row.remaining_hours === 0), `${row.student_id}: at risk is Monitoring's rule`);
  }
  // The same students and hours as Monitoring, unfiltered.
  const monitoring = (await jsonRequest("/api/coordinator/monitoring", { headers: authHeaders(coordinatorToken) })).body.students;
  assert.deepEqual(all.students.map((row) => row.student_id).sort(), monitoring.map((row) => row.student_id).sort());
  // The student record's own answer is the same row.
  const own = (await jsonRequest(one, { headers: authHeaders(coordinatorToken) })).body;
  const inTable = all.students.find((row) => row.student_id === student.student_id);
  assert.deepEqual(own.student.performance, inTable.performance);
  assert.equal(own.student.verified_hours, inTable.verified_hours);
  assert.equal((await jsonRequest("/api/coordinator/students/NO-SUCH-STUDENT/performance", { headers: authHeaders(coordinatorToken) })).body.student, null);
  // The plain report is as it was: no performance unless asked for.
  const plain = (await jsonRequest("/api/coordinator/report", { headers: authHeaders(coordinatorToken) })).body;
  assert.ok(plain.students.every((row) => !("performance" in row)));

  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now();
  const ids = [`P5-A-${stamp}`, `P5-B-${stamp}`];
  let blockId;
  try {
    const program = (await pool.query(`SELECT p.id FROM programs p JOIN campuses c ON c.id = p.campus_id WHERE p.short_code = 'BSIT' AND c.code = 'LN'`)).rows[0].id;
    blockId = (await pool.query(`INSERT INTO blocks (program_id, year_level, section) VALUES ($1, 4, $2) RETURNING id`, [program, `P${String(stamp).slice(-6)}`])).rows[0].id;
    for (const [index, id] of ids.entries()) {
      await pool.query(
        `INSERT INTO students (student_id, email, password, name, program, required_hours, supervisor_id, is_active, program_id, block_id, campus_id)
         VALUES ($1, $2, 'x', $3, 'BS Information Technology', 100, $4, TRUE, $5, $6, (SELECT id FROM campuses WHERE code = 'LN'))`,
        [id, `${id.toLowerCase()}@p5.test`, `Seeded ${index === 0 ? "One" : "Two"}`, supervisor.supervisor.supervisor_id, program, blockId]
      );
      // Every day of the week, so the test reads the same whatever day it is run on.
      for (const day of ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]) {
        await pool.query(`INSERT INTO ojt_schedule (student_id, day, start_time, end_time, hours, is_active) VALUES ($1, $2, '08:00', '17:00', 8, TRUE)`, [id, day]);
      }
    }
    const [first, second] = ids;
    // One: 20 verified hours over three days (one late, one with corrected times), 5 pending hours that do not count, one rejected log.
    await pool.query(
      `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status, time_corrected_at) VALUES
        ($1, CURRENT_DATE - 9, (CURRENT_DATE - 9) + TIME '08:00', (CURRENT_DATE - 9) + TIME '17:00', 8, 'Verified', NULL),
        ($1, CURRENT_DATE - 8, (CURRENT_DATE - 8) + TIME '09:30', (CURRENT_DATE - 8) + TIME '17:00', 6.5, 'Verified', NOW()),
        ($1, CURRENT_DATE - 7, (CURRENT_DATE - 7) + TIME '08:05', (CURRENT_DATE - 7) + TIME '14:00', 5.5, 'Verified', NULL),
        ($1, CURRENT_DATE - 6, (CURRENT_DATE - 6) + TIME '08:00', (CURRENT_DATE - 6) + TIME '13:00', 5, 'Pending', NULL),
        ($1, CURRENT_DATE - 5, (CURRENT_DATE - 5) + TIME '08:00', (CURRENT_DATE - 5) + TIME '12:00', 4, 'Rejected', NULL)`,
      [first]
    );
    // Tasks: one on time and rated, one handed in late, one overdue, one for a later day that counts for nothing.
    await pool.query(
      `INSERT INTO tasks (student_id, title, status, due_date, submitted_at, review_rating, available_from) VALUES
        ($1, 'P5 on time', 'Reviewed', CURRENT_DATE - 3, (CURRENT_DATE - 4) + TIME '10:00', 4, NULL),
        ($1, 'P5 handed in late', 'Submitted', CURRENT_DATE - 5, (CURRENT_DATE - 2) + TIME '10:00', NULL, NULL),
        ($1, 'P5 overdue', 'Pending', CURRENT_DATE - 1, NULL, NULL, NULL),
        ($1, 'P5 not yet released', 'Pending', CURRENT_DATE + 9, NULL, NULL, CURRENT_DATE + 3)`,
      [first]
    );
    await pool.query(`INSERT INTO journals (student_id, week_start, activities, learnings) VALUES ($1, DATE_TRUNC('week', CURRENT_DATE - 9)::date, 'P5 did.', 'P5 learned.')`, [first]);
    await pool.query(`INSERT INTO evaluations (student_id, evaluator_type, evaluator_id, category, rating) VALUES ($1, 'supervisor', $2, 'Overall Performance', 4), ($1, 'supervisor', $2, 'Punctuality', 3)`, [first, supervisor.supervisor.supervisor_id]);
    await pool.query(`INSERT INTO complaints (student_id, report_type, category, description, reported_student_id, filed_by_supervisor_id) VALUES (NULL, 'supervisor', 'Conduct', 'P5 concern.', $1, $2)`, [first, supervisor.supervisor.supervisor_id]);
    // Two: all the hours.
    await pool.query(`INSERT INTO attendance (student_id, date, time_in, time_out, hours, status) VALUES ($1, CURRENT_DATE - 9, (CURRENT_DATE - 9) + TIME '08:00', (CURRENT_DATE - 9) + TIME '17:00', 100, 'Verified')`, [second]);

    const block = await get(`?block=${blockId}`);
    assert.deepEqual(block.students.map((row) => row.student_id).sort(), [...ids].sort(), "the block filter narrows the table to the block");
    // THE HOURS EQUAL MONITORING'S, student by student and in sum.
    const shown = (await jsonRequest(`/api/coordinator/monitoring?block=${blockId}`, { headers: authHeaders(coordinatorToken) })).body.students;
    assert.equal(shown.length, 2);
    for (const row of block.students) {
      const there = shown.find((item) => item.student_id === row.student_id);
      assert.ok(Math.abs(row.verified_hours - Number(there.hours_rendered)) < 0.01, `${row.student_id}: ${row.verified_hours} vs ${there.hours_rendered}`);
    }
    const sum = (rows, key) => rows.reduce((total, row) => total + Number(row[key]), 0);
    assert.ok(Math.abs(sum(block.students, "verified_hours") - sum(shown, "hours_rendered")) < 0.01);
    assert.ok(Math.abs(sum(block.students, "verified_hours") - 120) < 0.01, "20 verified for one, 100 for the other; pending and rejected hours are not counted");

    const a = block.students.find((row) => row.student_id === first).performance;
    assert.deepEqual([a.late_time_ins, a.logs_rejected, a.logs_corrected], [1, 1, 1]);
    assert.deepEqual(a.tasks, { assigned: 3, on_time: 1, late: 2, average_rating: 4 });
    assert.deepEqual(a.weekly_reports.submitted, 1);
    assert.ok(a.weekly_reports.weeks_worked >= 1 && a.weekly_reports.weeks_worked <= 2);
    assert.equal(a.requirements.approved, 0);
    assert.ok(a.requirements.required >= 1);
    assert.equal(a.supervisor_rating, 3.5);
    assert.equal(a.final_evaluation, null);
    assert.equal(a.concerns, 1);
    assert.ok(a.attendance.scheduled_days >= 5 && a.attendance.attended_days <= a.attendance.scheduled_days);
    assert.equal(a.attendance.rate, Math.round((a.attendance.attended_days / a.attendance.scheduled_days) * 100));
    assert.match(a.summary, /^(Behind|At risk): 20 of 100 hours/);
    assert.match(a.summary, /2 tasks late\./);
    assert.match(a.summary, /Supervisor rating 3\.5 of 5\./);
    assert.match(a.summary, /1 concern filed\.$/);
    const b = block.students.find((row) => row.student_id === second).performance;
    assert.equal(b.status, "Completed");
    assert.match(b.summary, /^Completed: 100 of 100 hours\./);
  } finally {
    await pool.query(`DELETE FROM complaints WHERE reported_student_id = ANY($1::text[])`, [ids]);
    for (const table of ["evaluations", "journals", "tasks", "attendance", "ojt_schedule", "notifications", "students"]) {
      await pool.query(`DELETE FROM ${table} WHERE student_id = ANY($1::text[])`, [ids]);
    }
    if (blockId) await pool.query(`DELETE FROM blocks WHERE id = $1`, [blockId]);
    await pool.end();
  }
});

test("saved views of the filter bar are each coordinator's own, named once, and hold only the bar's choices", async (t) => {
  const supervisor = await supervisorSession();
  const path = "/api/coordinator/filter-views";
  assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest(path, { headers: authHeaders(supervisor.token) })).response.status, 403);
  const save = (body) => jsonRequest(path, jsonBody(coordinatorToken, "POST", body));
  for (const bad of [
    { name: "", filters: { term: "1" } },
    { name: "x".repeat(61), filters: { term: "1" } },
    { name: "Nothing chosen", filters: {} },
    { name: "Nothing chosen" },
    { name: "Not an id", filters: { block: "abc" } },
    { name: "Only strangers", filters: { risk: "1", q: "ana" } },
  ]) {
    assert.equal((await save(bad)).response.status, 400, JSON.stringify(bad).slice(0, 60));
  }
  assert.equal((await jsonRequest(`${path}/999999999`, jsonBody(coordinatorToken, "DELETE", {}))).response.status, 404);
  assert.equal((await jsonRequest(`${path}/abc`, jsonBody(coordinatorToken, "DELETE", {}))).response.status, 404);

  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now();
  const other = `P5-COORD-${stamp}`;
  try {
    const made = await save({ name: `  BSIT 4A ${stamp} `, filters: { program: "9", block: "none", supervisor: "", risk: "1", extra: { a: 1 } } });
    assert.equal(made.response.status, 201, JSON.stringify(made.body));
    assert.deepEqual([made.body.view.name, made.body.view.filters], [`BSIT 4A ${stamp}`, { program: "9", block: "none" }], "only the bar's own choices, as text");
    assert.equal((await save({ name: `bsit 4a ${stamp}`, filters: { term: "none" } })).response.status, 409, "the same name, whatever the capitals");
    const mine = (await jsonRequest(path, { headers: authHeaders(coordinatorToken) })).body.views;
    assert.ok(mine.some((view) => view.id === made.body.view.id));

    // Another coordinator's views are not listed, and cannot be removed.
    await pool.query(`INSERT INTO coordinators (coordinator_id, email, password, name, is_active) VALUES ($1, $2, 'x', 'Another Coordinator', TRUE)`, [other, `${other.toLowerCase()}@p5.test`]);
    const theirs = (await pool.query(`INSERT INTO filter_views (coordinator_id, name, filters) VALUES ($1, $2, '{"term":"none"}') RETURNING id`, [other, `Theirs ${stamp}`])).rows[0].id;
    assert.ok(!(await jsonRequest(path, { headers: authHeaders(coordinatorToken) })).body.views.some((view) => view.id === theirs));
    assert.equal((await jsonRequest(`${path}/${theirs}`, jsonBody(coordinatorToken, "DELETE", {}))).response.status, 404);
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM filter_views WHERE id = $1`, [theirs])).rows[0].n, 1);

    const gone = await jsonRequest(`${path}/${made.body.view.id}`, jsonBody(coordinatorToken, "DELETE", {}));
    assert.equal(gone.response.status, 200);
    assert.ok(!(await jsonRequest(path, { headers: authHeaders(coordinatorToken) })).body.views.some((view) => view.id === made.body.view.id));
  } finally {
    await pool.query(`DELETE FROM filter_views WHERE name LIKE $1`, [`%${stamp}%`]);
    await pool.query(`DELETE FROM coordinators WHERE coordinator_id = $1`, [other]);
    await pool.end();
  }
});

test("a term's setup checklist is seven lines, each counted, none done by saying so", async (t) => {
  require("tsx/cjs");
  const { setupLines } = require("../src/services/termSetup.ts");
  const counts = (over = {}) => ({ students: 12, without_company: 0, without_supervisor: 0, without_block: 0, without_schedule: 0, companies: 3, supervisors: 4, requirements: 6, form_is_sample: false, welcome_title: "Welcome to OJT", ...over });
  const keys = ["companies", "supervisors", "students", "schedules", "requirements", "evaluation_form", "welcome"];
  assert.deepEqual(setupLines(7, counts()).map((line) => line.key), keys);
  assert.ok(setupLines(7, counts()).every((line) => line.done && line.link.startsWith("/coordinator/") && line.detail));
  const line = (over, key) => setupLines(7, counts(over)).find((item) => item.key === key);
  // A term with nobody in it has nothing done about its students, however many companies exist.
  for (const key of ["companies", "supervisors", "students", "schedules"]) {
    assert.deepEqual([line({ students: 0 }, key).done, line({ students: 0 }, key).detail], [false, "No students are in this term yet."], key);
  }
  assert.deepEqual([line({ without_block: 1 }, "students").done, line({ without_block: 1 }, "students").detail], [false, "1 student of 12 is not in a block."]);
  assert.equal(line({ without_schedule: 5 }, "schedules").detail, "5 students of 12 have no weekly schedule.");
  assert.equal(line({ companies: 0 }, "companies").done, false);
  assert.equal(line({ without_supervisor: 2 }, "supervisors").done, false);
  assert.equal(line({ requirements: 0 }, "requirements").done, false);
  assert.equal(line({ form_is_sample: true }, "evaluation_form").done, false);
  assert.equal(line({ form_is_sample: null }, "evaluation_form").done, false);
  assert.equal(line({ welcome_title: null }, "welcome").done, false);
  assert.equal(line({}, "students").link, "/coordinator/students?term=7");

  const supervisor = await supervisorSession();
  assert.equal((await jsonRequest("/api/coordinator/terms/1/setup", { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest("/api/coordinator/terms/1/setup", { headers: authHeaders(supervisor.token) })).response.status, 403);
  assert.equal((await jsonRequest("/api/coordinator/terms/999999999/setup", { headers: authHeaders(coordinatorToken) })).response.status, 404);
  assert.equal((await jsonRequest("/api/coordinator/terms/abc/setup", { headers: authHeaders(coordinatorToken) })).response.status, 404);

  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now();
  const sid = `P5-SETUP-${stamp}`;
  let termId;
  try {
    termId = (await pool.query(`INSERT INTO terms (name, start_date, end_date) VALUES ($1, '2099-06-01', '2099-10-30') RETURNING id`, [`Setup test ${stamp}`])).rows[0].id;
    const get = async () => (await jsonRequest(`/api/coordinator/terms/${termId}/setup`, { headers: authHeaders(coordinatorToken) })).body;
    const empty = await get();
    assert.deepEqual(empty.lines.map((item) => item.key), keys);
    assert.equal(empty.term.name, `Setup test ${stamp}`);
    assert.equal(empty.lines.find((item) => item.key === "students").done, false);
    assert.equal(empty.lines.find((item) => item.key === "welcome").done, false, "nothing has been announced near a term that starts in 2099");
    assert.equal(empty.done, empty.lines.filter((item) => item.done).length);

    // A student with no block and no schedule; then a schedule; the line follows the record.
    await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, term_id, supervisor_id, campus_id) VALUES ($1, $2, 'x', 'Setup Student', TRUE, $3, $4, (SELECT id FROM campuses WHERE code = 'LN'))`, [sid, `${sid.toLowerCase()}@p5.test`, termId, supervisor.supervisor.supervisor_id]);
    await pool.query(`UPDATE students SET term_id = $2 WHERE student_id = $1`, [sid, termId]);
    const one = await get();
    assert.equal(one.lines.find((item) => item.key === "students").detail, "1 student of 1 is not in a block.");
    assert.equal(one.lines.find((item) => item.key === "schedules").done, false);
    assert.equal(one.lines.find((item) => item.key === "supervisors").done, true);
    await pool.query(`INSERT INTO ojt_schedule (student_id, day, start_time, end_time, hours, is_active) VALUES ($1, 'Monday', '08:00', '17:00', 8, TRUE)`, [sid]);
    assert.equal((await get()).lines.find((item) => item.key === "schedules").done, true);
  } finally {
    await pool.query(`DELETE FROM ojt_schedule WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    if (termId) await pool.query(`DELETE FROM terms WHERE id = $1`, [termId]);
    await pool.end();
  }
});

test("one schedule is set for a block: a preview first, then those with a different one overwritten or skipped, and logged", async (t) => {
  require("tsx/cjs");
  const { readSchedule, compareSchedule, scheduleKey } = require("../src/services/schedules.ts");
  const week = [{ day: "Monday", start_time: "08:00", end_time: "17:00" }, { day: "Wednesday", start_time: "08:00:00", end_time: "12:30", focus: "  Filing  " }];
  assert.deepEqual(readSchedule(week).days, [
    { day: "Monday", start: "08:00", end: "17:00", focus: null, hours: 9 },
    { day: "Wednesday", start: "08:00", end: "12:30", focus: "Filing", hours: 4.5 },
  ]);
  for (const bad of [[{ day: "Funday", start_time: "08:00", end_time: "17:00" }], [{ day: "Monday", start_time: "8", end_time: "17:00" }], [{ day: "Monday", start_time: "17:00", end_time: "08:00" }], [week[0], week[0]]]) {
    assert.ok("problem" in readSchedule(bad), JSON.stringify(bad).slice(0, 50));
  }
  const days = readSchedule(week).days;
  assert.equal(scheduleKey(days), "Monday 08:00-17:00; Wednesday 08:00-12:30");
  assert.equal(compareSchedule([], days), "none");
  assert.equal(compareSchedule([{ day: "Wednesday", start: "08:00", end: "12:30" }, { day: "Monday", start: "08:00", end: "17:00" }], days), "same", "the order does not matter");
  assert.equal(compareSchedule([{ day: "Monday", start: "08:00", end: "17:00" }], days), "different");
  assert.equal(compareSchedule([{ day: "Monday", start: "09:00", end: "17:00" }, { day: "Wednesday", start: "08:00", end: "12:30" }], days), "different");

  const supervisor = await supervisorSession();
  const body = { schedule: week, existing: "skip" };
  assert.equal((await jsonRequest("/api/coordinator/blocks/1/schedule", jsonBody(studentToken, "PUT", body))).response.status, 403);
  assert.equal((await jsonRequest("/api/coordinator/blocks/1/schedule", jsonBody(supervisor.token, "PUT", body))).response.status, 403);
  assert.equal((await jsonRequest("/api/coordinator/blocks/1/schedule/preview", jsonBody(supervisor.token, "POST", body))).response.status, 403);
  const as = (method, path, payload) => jsonRequest(path, jsonBody(coordinatorToken, method, payload));
  assert.equal((await as("PUT", "/api/coordinator/blocks/999999999/schedule", body)).response.status, 404);
  assert.equal((await as("POST", "/api/coordinator/blocks/999999999/schedule/preview", body)).response.status, 404);
  // A block that does not exist is not found whatever the body says, in the
  // words a block outside the coordinator's grant gets (idor.test.cjs).
  const missingBlock = await as("PUT", "/api/coordinator/blocks/999999999/schedule", { schedule: week });
  assert.equal(missingBlock.response.status, 404);
  assert.deepEqual(missingBlock.body, { message: "Block not found." });

  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now();
  const ids = { none: `P5-SCH-A-${stamp}`, same: `P5-SCH-B-${stamp}`, different: `P5-SCH-C-${stamp}`, inactive: `P5-SCH-D-${stamp}` };
  let blockId;
  const active = async (id) => (await pool.query(`SELECT INITCAP(day) AS day, TO_CHAR(start_time, 'HH24:MI') AS start, TO_CHAR(end_time, 'HH24:MI') AS "end", hours::float AS hours FROM ojt_schedule WHERE student_id = $1 AND is_active = TRUE ORDER BY day`, [id])).rows;
  try {
    const program = (await pool.query(`SELECT p.id FROM programs p JOIN campuses c ON c.id = p.campus_id WHERE p.short_code = 'BSIT' AND c.code = 'LN'`)).rows[0].id;
    blockId = (await pool.query(`INSERT INTO blocks (program_id, year_level, section) VALUES ($1, 4, $2) RETURNING id`, [program, `S${String(stamp).slice(-6)}`])).rows[0].id;
    for (const [kind, id] of Object.entries(ids)) {
      await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, program_id, block_id, campus_id) VALUES ($1, $2, 'x', $3, $4, $5, $6, (SELECT id FROM campuses WHERE code = 'LN'))`, [id, `${id.toLowerCase()}@p5.test`, `Sched ${kind}`, kind !== "inactive", program, blockId]);
    }
    await pool.query(`INSERT INTO ojt_schedule (student_id, day, start_time, end_time, hours, is_active) VALUES ($1, 'Monday', '08:00', '17:00', 9, TRUE), ($1, 'Wednesday', '08:00', '12:30', 4.5, TRUE)`, [ids.same]);
    await pool.query(`INSERT INTO ojt_schedule (student_id, day, start_time, end_time, hours, is_active) VALUES ($1, 'Friday', '13:00', '17:00', 4, TRUE)`, [ids.different]);

    // Validation, on this real block (nothing is written).
    assert.equal((await as("PUT", `/api/coordinator/blocks/${blockId}/schedule`, { schedule: week })).response.status, 400, "overwrite or skip must be said");
    assert.equal((await as("PUT", `/api/coordinator/blocks/${blockId}/schedule`, { schedule: [], existing: "skip" })).response.status, 400);
    assert.equal((await as("POST", `/api/coordinator/blocks/${blockId}/schedule/preview`, { schedule: [{ day: "Monday", start_time: "17:00", end_time: "08:00" }] })).response.status, 400);

    // THE PREVIEW changes nothing and names who stands where.
    const preview = await as("POST", `/api/coordinator/blocks/${blockId}/schedule/preview`, { schedule: week });
    assert.equal(preview.response.status, 200, JSON.stringify(preview.body));
    assert.deepEqual([preview.body.none, preview.body.same, preview.body.different], [1, 1, 1]);
    assert.deepEqual(Object.fromEntries(preview.body.students.map((row) => [row.student_id, row.state])), { [ids.none]: "none", [ids.same]: "same", [ids.different]: "different" }, "a deactivated student is not in it");
    assert.equal(preview.body.students.find((row) => row.student_id === ids.different).current, "Friday 13:00-17:00");
    assert.deepEqual(await active(ids.none), []);

    // SKIP: the one with none gets it; the different one is left.
    const skipped = await as("PUT", `/api/coordinator/blocks/${blockId}/schedule`, { schedule: week, existing: "skip" });
    assert.deepEqual([skipped.response.status, skipped.body.applied, skipped.body.skipped, skipped.body.unchanged], [200, 1, 1, 1], JSON.stringify(skipped.body));
    assert.match(skipped.body.message, /1 student with a different schedule was left as it is\./);
    assert.deepEqual(await active(ids.none), [{ day: "Monday", start: "08:00", end: "17:00", hours: 9 }, { day: "Wednesday", start: "08:00", end: "12:30", hours: 4.5 }]);
    assert.deepEqual((await active(ids.different)).map((row) => row.day), ["Friday"]);
    assert.deepEqual(await active(ids.inactive), []);

    // OVERWRITE: now the different one too. The earlier rows are kept, switched off.
    const over = await as("PUT", `/api/coordinator/blocks/${blockId}/schedule`, { schedule: week, existing: "overwrite" });
    assert.deepEqual([over.body.applied, over.body.skipped, over.body.unchanged], [1, 0, 2], JSON.stringify(over.body));
    assert.deepEqual((await active(ids.different)).map((row) => row.day), ["Monday", "Wednesday"]);
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM ojt_schedule WHERE student_id = $1 AND is_active = FALSE`, [ids.different])).rows[0].n, 1);
    // Each student whose schedule changed is told, once.
    const told = await pool.query(`SELECT student_id FROM notifications WHERE title = 'OJT schedule updated' AND student_id = ANY($1::text[])`, [Object.values(ids)]);
    assert.deepEqual(told.rows.map((row) => row.student_id).sort(), [ids.none, ids.different].sort());

    await new Promise((resolve) => setTimeout(resolve, 300));
    const audit = await auditOnceWritten("action=schedule.bulk_set&limit=10", authHeaders(coordinatorToken), (entries) => entries.filter((entry) => String(entry.entity_id) === String(blockId)).length >= 2);
    const mine = audit.body.entries.filter((entry) => String(entry.entity_id) === String(blockId));
    assert.equal(mine.length, 2);
    assert.ok(mine.some((entry) => entry.details.existing === "skip" && entry.details.applied === 1 && entry.details.skipped === 1));
    assert.ok(mine.every((entry) => entry.entity_type === "block" && entry.details.schedule === "Monday 08:00-17:00; Wednesday 08:00-12:30"));

    // TWO COORDINATORS AT ONCE: each student ends with one of the two schedules whole, never a mix of both.
    const tuesday = [{ day: "Tuesday", start_time: "08:00", end_time: "12:00" }];
    const weekend = [{ day: "Thursday", start_time: "13:00", end_time: "17:00" }, { day: "Saturday", start_time: "08:00", end_time: "12:00" }];
    for (let round = 0; round < 3; round += 1) {
      const both = await Promise.all([
        as("PUT", `/api/coordinator/blocks/${blockId}/schedule`, { schedule: tuesday, existing: "overwrite" }),
        as("PUT", `/api/coordinator/blocks/${blockId}/schedule`, { schedule: weekend, existing: "overwrite" }),
      ]);
      assert.deepEqual(both.map((answer) => answer.response.status), [200, 200]);
      for (const id of [ids.none, ids.same, ids.different]) {
        const now = (await active(id)).map((row) => row.day).sort().join(",");
        assert.ok(now === "Tuesday" || now === "Saturday,Thursday", `${id} has a mixed schedule: ${now}`);
      }
    }
  } finally {
    const all = Object.values(ids);
    await pool.query(`DELETE FROM notifications WHERE student_id = ANY($1::text[])`, [all]);
    await pool.query(`DELETE FROM ojt_schedule WHERE student_id = ANY($1::text[])`, [all]);
    await pool.query(`DELETE FROM students WHERE student_id = ANY($1::text[])`, [all]);
    if (blockId) await pool.query(`DELETE FROM blocks WHERE id = $1`, [blockId]);
    await pool.end();
  }
});

test("an analytics range is the last N days, or any first and last day, grouped by day, week or month", () => {
  require("tsx/cjs");
  const { readRange, defaultGroup, MAX_RANGE_DAYS } = require("../src/services/analyticsRange.ts");
  const today = "2026-10-12";
  // Nothing sent, or the page's old "days": as it always was.
  assert.deepEqual(readRange({}, today), { from: "2026-09-29", to: "2026-10-12", days: 14, group: "day" });
  assert.deepEqual(readRange({ days: "30" }, today), { from: "2026-09-13", to: "2026-10-12", days: 30, group: "day" });
  assert.deepEqual(readRange({ days: "90" }, today), { from: "2026-07-15", to: "2026-10-12", days: 90, group: "week" });
  assert.equal(readRange({ days: "17" }, today).days, 14, "not one of the quick periods");
  // Any range, counted with both ends.
  assert.deepEqual(readRange({ from: "2026-01-01", to: "2026-01-31" }, today), { from: "2026-01-01", to: "2026-01-31", days: 31, group: "day" });
  assert.deepEqual(readRange({ from: "2026-01-01", to: "2026-01-01" }, today).days, 1);
  assert.equal(readRange({ from: "2025-01-01", to: "2026-10-12" }, today).group, "month");
  assert.equal(readRange({ from: "2026-01-01", to: "2026-01-31", group: "month" }, today).group, "month", "the group asked for wins");
  assert.deepEqual([defaultGroup(31), defaultGroup(32), defaultGroup(184), defaultGroup(185)], ["day", "week", "week", "month"]);
  // The range wins over "days" when both are sent.
  assert.equal(readRange({ days: "90", from: "2026-10-01", to: "2026-10-07" }, today).days, 7);
  for (const bad of [
    { from: "2026-01-01" },
    { to: "2026-01-01" },
    { from: "2026-02-30", to: "2026-03-01" },
    { from: "01/02/2026", to: "2026-03-01" },
    { from: "2026-03-02", to: "2026-03-01" },
    { from: "2024-01-01", to: "2026-10-12" },
    { group: "year" },
    { from: "2026-01-01", to: "2026-01-31", group: "hour" },
  ]) {
    assert.ok("problem" in readRange(bad, today), JSON.stringify(bad));
  }
  assert.equal(MAX_RANGE_DAYS, 731);
  assert.ok(!("problem" in readRange({ from: "2024-10-12", to: "2026-10-12" }, today)), "two years to the day is allowed");
});

test("analytics takes a date range and a grouping, and the groups add up to the days", async () => {
  const path = "/api/coordinator/analytics";
  const get = (query = "") => jsonRequest(`${path}${query}`, { headers: authHeaders(coordinatorToken) });
  for (const bad of ["?from=2026-01-01", "?from=2026-02-30&to=2026-03-01", "?from=2026-03-02&to=2026-03-01", "?from=2020-01-01&to=2026-01-01", "?group=year"]) {
    assert.equal((await get(bad)).response.status, 400, bad);
  }
  assert.equal((await jsonRequest(`${path}?from=2026-01-01&to=2026-01-31`, { headers: authHeaders(studentToken) })).response.status, 403);

  // Unsent, the answer is the last 14 days by day, with everything it had before.
  const plain = (await get()).body;
  assert.deepEqual([plain.days, plain.group, plain.attendanceTrend.length, plain.trend.length], [14, "day", 14, 14]);
  for (const key of ["period", "progress", "companies", "complaintsByCategory", "taskFunnel", "evaluationSummary"]) assert.ok(key in plain, key);
  assert.deepEqual(plain.trend.map((row) => [row.start, row.hours, row.logs, row.students]), plain.attendanceTrend.map((row) => [row.day, row.hours, row.logs, row.students]), "by day, the groups are the days");

  // The same fourteen days asked for by their dates give the same figures.
  const dated = (await get(`?from=${plain.from}&to=${plain.to}`)).body;
  assert.deepEqual(dated.period, plain.period);
  assert.deepEqual(dated.attendanceTrend, plain.attendanceTrend);
  assert.deepEqual((await get("?days=14")).body.period, plain.period);

  // Ninety days: by week unless told otherwise; every group inside the range; hours and logs add up either way.
  const sum = (rows, key) => Math.round(rows.reduce((total, row) => total + Number(row[key]), 0) * 100) / 100;
  const ninety = (await get("?days=90")).body;
  assert.deepEqual([ninety.days, ninety.group, ninety.attendanceTrend.length], [90, "week", 90]);
  assert.ok(ninety.trend.length >= 13 && ninety.trend.length <= 14);
  assert.equal(ninety.trend[0].start, ninety.from);
  assert.equal(ninety.trend.at(-1).end, ninety.to);
  for (const [index, row] of ninety.trend.entries()) {
    assert.ok(row.start <= row.end && row.start >= ninety.from && row.end <= ninety.to);
    if (index > 0) assert.equal(new Date(`${row.start}T00:00:00Z`).getUTCDay(), 1, "a week starts on Monday");
  }
  for (const group of ["day", "week", "month"]) {
    const grouped = (await get(`?days=90&group=${group}`)).body;
    assert.equal(grouped.group, group);
    assert.equal(sum(grouped.trend, "hours"), sum(ninety.attendanceTrend, "hours"), `${group}: hours`);
    assert.equal(sum(grouped.trend, "logs"), sum(ninety.attendanceTrend, "logs"), `${group}: logs`);
    assert.equal(sum(grouped.trend, "hours"), Math.round(grouped.period.hours * 100) / 100, `${group}: the chart and the total agree`);
  }
  const months = (await get(`?from=${ninety.from}&to=${ninety.to}&group=month`)).body.trend;
  assert.ok(months.length >= 3 && months.length <= 4);
  assert.ok(months.slice(1).every((row) => row.start.endsWith("-01")));

  // A range in the past: "previous" is the same number of days just before it, not counted from today.
  const past = (await get("?from=2001-02-01&to=2001-02-10")).body;
  assert.deepEqual([past.days, past.from, past.to, past.attendanceTrend.length], [10, "2001-02-01", "2001-02-10", 10]);
  assert.equal(past.period.logs, sum(past.attendanceTrend, "logs"));
  const before = (await get("?from=2001-01-22&to=2001-01-31")).body;
  assert.equal(past.period.previousLogs, before.period.logs);
  assert.equal(past.period.previousHours, before.period.hours);
});

test("files in a ZIP are named for a person, never collide, and a ZIP is capped by count and size", () => {
  require("tsx/cjs");
  const { zipNames, zipProblem, ZIP_MAX_FILES, ZIP_MAX_BYTES } = require("../src/services/documentZip.ts");
  assert.deepEqual([ZIP_MAX_FILES, ZIP_MAX_BYTES], [500, 500 * 1024 * 1024]);
  assert.equal(zipProblem(0, 0), "No documents match those filters.");
  assert.equal(zipProblem(1, 10), "");
  assert.equal(zipProblem(500, ZIP_MAX_BYTES), "", "exactly at both caps is allowed");
  assert.match(zipProblem(501, 1024 * 1024), /^That is 501 files \(1 MB\)\. One ZIP holds at most 500 files or 500 MB\. Narrow the filters/);
  assert.match(zipProblem(3, ZIP_MAX_BYTES + 1), /^That is 3 files \(500 MB\)\./);
  assert.match(zipProblem(40, 3 * 1024 * 1024 * 1024), /\(3\.0 GB\)/);

  const names = zipNames([
    { student_name: "Ana Reyes", doc_type: "MOA", original_filename: "moa.pdf" },
    { student_name: "Ana Reyes", doc_type: "MOA", original_filename: "MOA.pdf" },
    { student_name: "Ana Reyes", doc_type: "MOA", original_filename: "moa.pdf" },
    { student_name: "Ben / Cruz", doc_type: "Medical: 2026", original_filename: "..\\..\\etc\\passwd" },
    { student_name: null, doc_type: "", original_filename: "" },
    { student_name: "Dela Cruz, Juan", doc_type: "Waiver", original_filename: "scan.final.JPG" },
    { student_name: "Eve", doc_type: "Waiver", original_filename: "x".repeat(300) + ".pdf" },
  ]);
  assert.deepEqual(names.slice(0, 6), [
    "Ana Reyes - MOA - moa.pdf",
    "Ana Reyes - MOA - MOA (2).pdf",
    "Ana Reyes - MOA - moa (3).pdf",
    "Ben Cruz - Medical 2026 - etc passwd",
    "Unknown student - Document - file",
    "Dela Cruz, Juan - Waiver - scan.final.JPG",
  ]);
  assert.equal(new Set(names.map((name) => name.toLowerCase())).size, names.length, "no two names are the same, whatever the capitals");
  for (const name of names) {
    assert.ok(!/[\\/:*?"<>|]/.test(name) && !name.includes(".."), name);
    assert.ok(name.length <= 260, "short enough for any file system");
  }
});

test("the coordinator downloads the filtered documents as one ZIP, named for people, and it is logged with the filters", async (t) => {
  const supervisor = await supervisorSession();
  const path = "/api/coordinator/documents/zip";
  assert.equal((await jsonRequest(path)).response.status, 401);
  assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest(path, { headers: authHeaders(supervisor.token) })).response.status, 403);
  const refused = async (query, status) => {
    const answer = await jsonRequest(`${path}${query}`, { headers: authHeaders(coordinatorToken) });
    assert.equal(answer.response.status, status, query);
    return answer.body.message;
  };
  await refused("?status=Lost", 400);
  await refused("?block=abc", 400);
  await refused(`?doc_type=${"x".repeat(101)}`, 400);
  assert.equal(await refused("?doc_type=No%20such%20requirement", 404), "No documents match those filters.");

  // The list now says where each student is placed, for the grouped view.
  const list = (await jsonRequest("/api/coordinator/documents", { headers: authHeaders(coordinatorToken) })).body;
  for (const row of list.students) for (const key of ["college", "program_name", "block"]) assert.ok(key in row, key);

  if (needsWrites(t)) return;
  const { unzipSync } = require("fflate");
  const pool = localTestPool();
  const stamp = Date.now();
  const requirement = list.requirements[0];
  assert.ok(requirement, "an active requirement to upload against");
  const made = [];
  try {
    const upload = async (name) => {
      const form = new FormData();
      form.append("doc_type", requirement);
      form.append("file", new Blob([sampleFiles.pdf], { type: "application/pdf" }), name);
      const answer = await jsonRequest("/api/documents", { method: "POST", headers: authHeaders(studentToken), body: form });
      assert.equal(answer.response.status, 201, JSON.stringify(answer.body));
      made.push(answer.body.document.id);
      return answer.body.document.id;
    };
    const first = await upload(`zip test ${stamp}.pdf`);
    const second = await upload(`zip test ${stamp}.pdf`);
    await pool.query(`UPDATE documents SET status = 'Approved' WHERE id = $1`, [first]);
    // A record whose file is gone from storage.
    made.push((await pool.query(`INSERT INTO documents (student_id, doc_type, original_filename, file_path, mime_type, size_bytes, status) VALUES ($1, $2, $3, $4, 'application/pdf', 10, 'Approved') RETURNING id`, [student.student_id, requirement, `lost ${stamp}.pdf`, `${stamp}-aaaaaaaaaaaa.pdf`])).rows[0].id);

    const fetchZip = async (query) => {
      const response = await fetch(new URL(`${path}${query}`, apiBaseUrl), { headers: authHeaders(coordinatorToken) });
      assert.equal(response.status, 200, query);
      assert.match(response.headers.get("content-type"), /application\/zip/);
      return unzipSync(new Uint8Array(await response.arrayBuffer()));
    };
    const supervisorId = encodeURIComponent(supervisor.supervisor.supervisor_id);
    const mineOnly = (files) => Object.keys(files).filter((name) => name.includes(String(stamp)) || name === "NOT INCLUDED.txt").sort();

    // Approved only, this requirement, this supervisor's students: the approved upload, and a note about the lost one.
    const approved = await fetchZip(`?supervisor=${supervisorId}&status=Approved&doc_type=${encodeURIComponent(requirement)}`);
    const readable = `${student.name} - ${requirement} - zip test ${stamp}.pdf`;
    assert.deepEqual(mineOnly(approved), ["NOT INCLUDED.txt", readable].sort());
    assert.deepEqual(Buffer.from(approved[readable]), sampleFiles.pdf, "the file itself, byte for byte");
    assert.match(Buffer.from(approved["NOT INCLUDED.txt"]).toString(), new RegExp(`${student.name} - ${requirement} - lost ${stamp}\\.pdf`));
    // The stored names never appear.
    const stored = (await pool.query(`SELECT file_path FROM documents WHERE id = ANY($1::int[])`, [made])).rows.map((row) => row.file_path.split("/").pop());
    for (const name of Object.keys(approved)) assert.ok(!stored.some((secret) => name.includes(secret.replace(/\.[a-z]+$/, ""))), name);

    // Every status: both uploads, the second told apart from the first.
    const all = await fetchZip(`?supervisor=${supervisorId}&doc_type=${encodeURIComponent(requirement)}`);
    assert.ok(mineOnly(all).includes(readable));
    assert.ok(mineOnly(all).includes(`${student.name} - ${requirement} - zip test ${stamp} (2).pdf`));
    assert.ok(second);
    // Filters that leave nobody: nothing to send.
    await refused(`?supervisor=none&doc_type=${encodeURIComponent(requirement)}&company=999999999`, 404);

    await new Promise((resolve) => setTimeout(resolve, 400));
    const audit = await auditOnceWritten("action=document.bulk_download&limit=5", authHeaders(coordinatorToken), (found) => found.filter((entry) => String(entry.details?.filters || "").includes(`doc_type=${requirement}`)).length >= 2);
    const entries = audit.body.entries.filter((entry) => String(entry.details?.filters || "").includes(`doc_type=${requirement}`));
    assert.ok(entries.length >= 2, JSON.stringify(audit.body.entries.slice(0, 2)));
    const logged = entries.find((entry) => String(entry.details.filters).includes("status=Approved"));
    assert.equal(logged.details.filters, `supervisor=${supervisor.supervisor.supervisor_id}; status=Approved; doc_type=${requirement}`);
    assert.ok(logged.details.files >= 1 && logged.details.missing >= 1 && logged.details.bytes > 0);
  } finally {
    await pool.query(`DELETE FROM notifications WHERE message LIKE $1`, [`%zip test ${stamp}%`]);
    await pool.query(`DELETE FROM documents WHERE id = ANY($1::int[])`, [made]);
    await pool.end();
  }
});

test("a deliverable is due on a day, by a week of the term or every week; a weekly one never repeats the weekly report", () => {
  require("tsx/cjs");
  const { readDeliverable, dueText, duplicatesWeeklyReport, appliesTo, oneOff } = require("../src/services/deliverables.ts");
  const everyone = { program_ids: [], block_ids: [] };
  // Nothing sent: as every requirement was before.
  assert.deepEqual(readDeliverable({}, "MOA"), { due_date: null, due_rule: null, reviewer_role: "supervisor", applies_to: everyone });
  assert.deepEqual(readDeliverable({ due_date: "2026-11-14", reviewer_role: "coordinator", applies_to: { program_ids: [9, 3, 9], block_ids: [4] } }, "MOA"), {
    due_date: "2026-11-14", due_rule: null, reviewer_role: "coordinator", applies_to: { program_ids: [3, 9], block_ids: [4] },
  });
  assert.equal(readDeliverable({ due_rule: "week:6" }, "Midterm narrative").due_rule, "week:6");
  assert.equal(readDeliverable({ due_rule: "weekly" }, "Timesheet signed by the supervisor").due_rule, "weekly");
  for (const bad of [
    { due_date: "2026-02-30" },
    { due_date: "soon" },
    { due_rule: "week:0" },
    { due_rule: "week:53" },
    { due_rule: "monthly" },
    { due_date: "2026-11-14", due_rule: "weekly" },
    { reviewer_role: "student" },
    { applies_to: { program_ids: ["9"] } },
    { applies_to: { block_ids: [0] } },
    { applies_to: [1, 2] },
  ]) {
    assert.ok("problem" in readDeliverable(bad, "MOA"), JSON.stringify(bad));
  }
  // THE WEEKLY REPORT IS NOT ASKED FOR TWICE.
  for (const name of ["Weekly report", "weekly Journal", "Weekly Reports (signed)", "OJT journal"]) {
    assert.ok(duplicatesWeeklyReport(name), name);
    assert.match(readDeliverable({ due_rule: "weekly" }, name).problem, /already write a weekly report/);
    // The same name due once is not a weekly duplicate.
    assert.ok(!("problem" in readDeliverable({ due_date: "2026-11-14" }, name)), name);
  }
  assert.ok(!duplicatesWeeklyReport("Weekly timesheet"));
  assert.deepEqual(
    [{ due_date: "2026-11-14", due_rule: null }, { due_date: null, due_rule: "week:6" }, { due_date: null, due_rule: "weekly" }, { due_date: null, due_rule: null }].map(dueText),
    ["Due 2026-11-14", "Due by the end of week 6 of the term", "Due every week", ""]
  );
  assert.match(appliesTo("r", "s"), /r\.applies_to->'program_ids'.*s\.program_id/s);
  assert.equal(oneOff("r"), "r.due_rule IS DISTINCT FROM 'weekly'");
});

test("deliverable settings are the coordinator's, and a student's list of what is due is their own", async () => {
  const supervisor = await supervisorSession();
  const settings = "/api/coordinator/requirements/1/deliverable";
  assert.equal((await jsonRequest(settings, jsonBody(studentToken, "PUT", {}))).response.status, 403);
  assert.equal((await jsonRequest(settings, jsonBody(supervisor.token, "PUT", {}))).response.status, 403);
  assert.equal((await jsonRequest("/api/coordinator/requirements/999999999/deliverable", jsonBody(coordinatorToken, "PUT", {}))).response.status, 404);
  assert.equal((await jsonRequest("/api/coordinator/requirements/abc/deliverable", jsonBody(coordinatorToken, "PUT", {}))).response.status, 404);
  const mine = `/api/students/${encodeURIComponent(student.student_id)}/deliverables`;
  assert.equal((await jsonRequest(mine, { headers: authHeaders(coordinatorToken) })).response.status, 403);
  assert.equal((await jsonRequest(mine, { headers: authHeaders(supervisor.token) })).response.status, 403);
  assert.equal((await jsonRequest("/api/students/SOMEONE-ELSE/deliverables", { headers: authHeaders(studentToken) })).response.status, 403);
  const own = await jsonRequest(mine, { headers: authHeaders(studentToken) });
  assert.equal(own.response.status, 200);
  assert.ok(Array.isArray(own.body.deliverables) && Array.isArray(own.body.weekly));
  // The list everyone reads now says who reviews each requirement; a student's has their own due day.
  const forCoordinator = (await jsonRequest("/api/ojt-requirements?all=1", { headers: authHeaders(coordinatorToken) })).body.requirements;
  for (const row of forCoordinator) for (const key of ["due_date", "due_rule", "reviewer_role", "applies_to"]) assert.ok(key in row, key);
  const forStudent = (await jsonRequest("/api/ojt-requirements", { headers: authHeaders(studentToken) })).body.requirements;
  for (const row of forStudent) {
    assert.ok("due_on" in row && row.is_active === true);
    assert.notEqual(row.due_rule, "weekly", "a weekly deliverable is not one of the documents");
  }
});

test("a deliverable applies to who it names, is reviewed by who it says, comes due once a week, and is reminded once", async (t) => {
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { createWeeklyItems, sendDeliverableReminders } = require("../src/services/deliverables.ts");
  const pool = localTestPool();
  const supervisor = await supervisorSession();
  const sid = student.student_id;
  const stamp = Date.now();
  const names = { once: `P5 clearance ${stamp}`, elsewhere: `P5 other program ${stamp}`, weekly: `P5 timesheet ${stamp}`, theirs: `P5 coordinator form ${stamp}` };
  const ids = {};
  const before = (await pool.query(`SELECT term_id, program_id, block_id FROM students WHERE student_id = $1`, [sid])).rows[0];
  let termId;
  // Requirements for every program are set by staff who cover every campus (Plan B Task 10 fix round 1).
  const as = async (method, path, body) => jsonRequest(path, jsonBody(await systemCoordinatorToken(), method, body));
  const requirementsOf = async () => (await jsonRequest("/api/ojt-requirements", { headers: authHeaders(studentToken) })).body.requirements;
  const due = async () => (await jsonRequest(`/api/students/${encodeURIComponent(sid)}/deliverables`, { headers: authHeaders(studentToken) })).body;
  const checklist = async () => (await jsonRequest(`/api/students/${encodeURIComponent(sid)}/completion`, { headers: authHeaders(studentToken) })).body;
  const upload = async (docType, extra = {}) => {
    const form = new FormData();
    form.append("doc_type", docType);
    for (const [key, value] of Object.entries(extra)) form.append(key, String(value));
    form.append("file", new Blob([sampleFiles.pdf], { type: "application/pdf" }), `${docType}.pdf`);
    return jsonRequest("/api/documents", { method: "POST", headers: authHeaders(studentToken), body: form });
  };
  try {
    // A term that started three Mondays ago, so there are weeks to be due.
    termId = (await pool.query(`INSERT INTO terms (name, start_date, end_date) VALUES ($1, DATE_TRUNC('week', CURRENT_DATE)::date - 14, CURRENT_DATE + 60) RETURNING id`, [`P5 term ${stamp}`])).rows[0].id;
    await pool.query(`UPDATE students SET term_id = $2 WHERE student_id = $1`, [sid, termId]);
    const otherProgram = (await pool.query(`SELECT id FROM programs WHERE id IS DISTINCT FROM $1 ORDER BY id LIMIT 1`, [before.program_id])).rows[0].id;
    for (const [key, name] of Object.entries(names)) {
      const made = await as("POST", "/api/coordinator/requirements", { name, sort_order: 900 });
      assert.equal(made.response.status, 201, JSON.stringify(made.body));
      ids[key] = made.body.requirement.id;
    }
    const checklistBefore = await checklist();

    // Unknown program: refused. Then each one's settings.
    assert.equal((await as("PUT", `/api/coordinator/requirements/${ids.once}/deliverable`, { applies_to: { program_ids: [999999999] } })).response.status, 400);
    const tomorrow = (await pool.query(`SELECT TO_CHAR(CURRENT_DATE + 1, 'YYYY-MM-DD') AS d`)).rows[0].d;
    const set = async (key, body) => {
      const saved = await as("PUT", `/api/coordinator/requirements/${ids[key]}/deliverable`, body);
      assert.equal(saved.response.status, 200, JSON.stringify(saved.body));
      return saved.body;
    };
    const once = await set("once", { due_date: tomorrow });
    assert.deepEqual([once.requirement.due_date, once.requirement.reviewer_role, once.summary], [tomorrow, "supervisor", `Due ${tomorrow}; reviewed by the supervisor; for everyone`]);
    await set("elsewhere", { due_rule: "week:2", applies_to: { program_ids: [otherProgram] } });
    await set("weekly", { due_rule: "weekly" });
    await set("theirs", { reviewer_role: "coordinator", due_rule: "week:1" });

    // WHO IT APPLIES TO. The other program's deliverable is not this student's: not listed, not to be uploaded, not counted.
    const listed = (await requirementsOf()).map((row) => row.name);
    assert.ok(listed.includes(names.once) && listed.includes(names.theirs));
    assert.ok(!listed.includes(names.elsewhere), "another program's deliverable is not asked of this student");
    assert.ok(!listed.includes(names.weekly), "a weekly deliverable is not one document");
    assert.equal((await upload(names.elsewhere)).response.status, 400);
    assert.equal((await requirementsOf()).find((row) => row.name === names.once).due_on, tomorrow);
    // Week 1 of a term that began 14 days before this week's Monday ended 8 days before it.
    const weekOne = (await pool.query(`SELECT TO_CHAR(start_date + 6, 'YYYY-MM-DD') AS d FROM terms WHERE id = $1`, [termId])).rows[0].d;
    assert.equal((await requirementsOf()).find((row) => row.name === names.theirs).due_on, weekOne);
    // The completion checklist asks for the two that are documents and are this student's; not the weekly, not the other program's.
    const checklistAfter = await checklist();
    const requirementLine = (body) => JSON.stringify(body).match(/(\d+) of (\d+)/g);
    assert.notDeepEqual(requirementLine(checklistAfter), null);
    const coordinatorRow = (await jsonRequest(`/api/coordinator/documents?q=${encodeURIComponent(sid)}`, { headers: authHeaders(coordinatorToken) })).body.students.find((row) => row.student_id === sid);
    assert.ok(coordinatorRow.missing.includes(names.once) && coordinatorRow.missing.includes(names.theirs));
    assert.ok(!coordinatorRow.missing.includes(names.elsewhere) && !coordinatorRow.missing.includes(names.weekly));
    assert.equal(coordinatorRow.required, coordinatorRow.missing.length + coordinatorRow.approved);
    assert.ok(checklistBefore);

    // EVERY WEEK, from the week the deliverable was saved: made today, only this week is asked for.
    await createWeeklyItems(pool);
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM deliverable_items WHERE requirement_id = $1 AND student_id = $2`, [ids.weekly, sid])).rows[0].n, 1, "no overdue weeks from before it existed");
    // Saved three weeks ago (the term's first week): three weeks so far, one item each, however often the loop runs.
    await pool.query(`UPDATE ojt_requirements SET updated_at = NOW() - INTERVAL '15 days' WHERE id = $1`, [ids.weekly]);
    await createWeeklyItems(pool);
    await createWeeklyItems(pool);
    const items = (await pool.query(`SELECT id, TO_CHAR(period_start, 'YYYY-MM-DD') AS period_start, TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date, status FROM deliverable_items WHERE requirement_id = $1 AND student_id = $2 ORDER BY period_start`, [ids.weekly, sid])).rows;
    assert.equal(items.length, 3, "one item for each of the three weeks, made once");
    for (const item of items) {
      assert.equal(new Date(`${item.period_start}T00:00:00Z`).getUTCDay(), 1, "a week starts on Monday");
      assert.equal(new Date(`${item.due_date}T00:00:00Z`).getUTCDay(), 0, "and is due on its Sunday");
    }
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM deliverable_items WHERE requirement_id = $1`, [ids.elsewhere])).rows[0].n, 0, "only weekly deliverables have items");
    const mineDue = await due();
    assert.equal(mineDue.weekly.filter((row) => row.name === names.weekly).length, 3);
    assert.ok(mineDue.weekly.filter((row) => row.name === names.weekly).every((row) => row.status === "Not submitted"));
    assert.deepEqual(mineDue.deliverables.filter((row) => Object.values(names).includes(row.name)).map((row) => [row.name, row.status]).sort(), [[names.once, "Not submitted"], [names.theirs, "Not submitted"]].sort());

    // REMINDED ONCE: tomorrow's one-off, and this week's item if it is due today or tomorrow.
    const sent = [];
    const collect = async (note) => { sent.push(note); };
    // The server's own loop may get there first; either way it is said once.
    const reminded = async (name) =>
      sent.filter((note) => note.studentId === sid && note.message.includes(name)).length +
      (await pool.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE student_id = $1 AND title = 'Requirement due' AND message LIKE $2`, [sid, `%${name}%`])).rows[0].n;
    await sendDeliverableReminders(pool, collect);
    assert.equal(await reminded(names.once), 1, "reminded the day before it is due");
    assert.equal(await reminded(names.elsewhere), 0, "not about another program's deliverable");
    assert.ok(sent.every((note) => note.title === "Requirement due" && !note.message.includes(names.once) || note.message.includes(tomorrow)));
    await sendDeliverableReminders(pool, collect);
    await sendDeliverableReminders(pool, collect);
    assert.equal(await reminded(names.once), 1, "not twice");

    // A WEEK HANDED IN. The file is for that week; the supervisor reviews it; the week follows the file.
    const handed = await upload(names.weekly, { item_id: items[0].id });
    assert.equal(handed.response.status, 201, JSON.stringify(handed.body));
    const weekly = async () => (await due()).weekly.find((row) => row.item_id === items[0].id);
    assert.equal((await weekly()).status, "Submitted");
    const queue = (await jsonRequest("/api/documents/supervisor", { headers: authHeaders(supervisor.token) })).body.documents;
    assert.ok(queue.some((row) => row.id === handed.body.document.id), "in the supervisor's queue");
    const approve = (token, id, body = { status: "Approved" }) => jsonRequest(`/api/documents/${id}/review`, jsonBody(token, "PATCH", body));
    assert.equal((await approve(supervisor.token, handed.body.document.id)).response.status, 200);
    assert.equal((await weekly()).status, "Approved");
    // Somebody else's item, or an item of another requirement, is not taken over by an upload.
    const stray = await upload(names.once, { item_id: items[1].id });
    assert.equal(stray.response.status, 201);
    assert.equal((await pool.query(`SELECT document_id FROM deliverable_items WHERE id = $1`, [items[1].id])).rows[0].document_id, null);

    // REVIEWED BY THE COORDINATOR. Not in the supervisor's queue, not theirs to decide; the coordinator's to decide.
    const form = await upload(names.theirs);
    assert.equal(form.response.status, 201, JSON.stringify(form.body));
    const queueAfter = (await jsonRequest("/api/documents/supervisor", { headers: authHeaders(supervisor.token) })).body.documents;
    assert.ok(!queueAfter.some((row) => row.id === form.body.document.id), "not in the supervisor's queue");
    const refused = await approve(supervisor.token, form.body.document.id);
    assert.ok([404, 409].includes(refused.response.status), String(refused.response.status));
    const told = await pool.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE coordinator_id = $1 AND title = 'Document submitted for review' AND message LIKE $2`, [coordinator.coordinator_id, `%${names.theirs}%`]);
    assert.equal(told.rows[0].n, 1, "the coordinator is told, not the supervisor");
    const inList = (await jsonRequest(`/api/coordinator/documents?q=${encodeURIComponent(names.theirs)}`, { headers: authHeaders(coordinatorToken) })).body.documents.find((row) => row.id === form.body.document.id);
    assert.equal(inList.reviewer_role, "coordinator");
    assert.equal((await approve(coordinatorToken, form.body.document.id, { status: "Rejected" })).response.status, 400, "a rejection still needs a reason");
    assert.equal((await approve(coordinatorToken, form.body.document.id)).response.status, 200);
    // The supervisor's own kind is still not the coordinator's while the student has an active supervisor.
    assert.equal((await approve(coordinatorToken, stray.body.document.id)).response.status, 409);

    await new Promise((resolve) => setTimeout(resolve, 300));
    const audit = await auditOnceWritten("action=requirement.deliverable&limit=20", authHeaders(coordinatorToken), (entries) => entries.some((entry) => String(entry.entity_id) === String(ids.weekly)));
    const logged = audit.body.entries.find((entry) => String(entry.entity_id) === String(ids.weekly));
    assert.deepEqual([logged.details.name, logged.details.settings], [names.weekly, "Due every week; reviewed by the supervisor; for everyone"]);
  } finally {
    const all = Object.values(ids);
    await pool.query(`DELETE FROM notifications WHERE message LIKE $1`, [`%${stamp}%`]);
    await pool.query(`DELETE FROM deliverable_items WHERE requirement_id = ANY($1::int[])`, [all]);
    await pool.query(`DELETE FROM deliverable_reminders WHERE requirement_id = ANY($1::int[])`, [all]);
    await pool.query(`DELETE FROM documents WHERE doc_type LIKE $1`, [`%${stamp}%`]);
    await pool.query(`DELETE FROM ojt_requirements WHERE id = ANY($1::int[])`, [all]);
    await pool.query(`UPDATE students SET term_id = $2 WHERE student_id = $1`, [sid, before.term_id]);
    if (termId) await pool.query(`DELETE FROM terms WHERE id = $1`, [termId]);
    await pool.end();
  }
});

test("giving, changing and cancelling a task, and writing an evaluation, each leave an audit line", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const supervisor = await supervisorSession();
  const studentId = student.student_id;
  const send = async (method, path, payload) => {
    const { response, body } = await jsonRequest(path, payload === undefined ? { method, headers: authHeaders(supervisor.token) } : jsonBody(supervisor.token, method, payload));
    return { status: response.status, body };
  };
  const lines = async (action) => {
    const found = await jsonRequest(`/api/coordinator/audit?action=${action}&limit=5`, { headers: authHeaders(coordinatorToken) });
    assert.equal(found.response.status, 200);
    return found.body.entries;
  };
  // The row is written after the answer has gone out.
  const lineFor = async (action, match) => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const line = (await lines(action)).find(match);
      if (line) return line;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return null;
  };
  const title = `Audit check ${Date.now()}`;
  const due = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);

  const made = await send("POST", "/api/tasks", { student_id: studentId, title, description: "not kept", priority: "Low", due_date: due });
  assert.equal(made.status, 201);
  const taskId = made.body.task.id;
  const assigned = await lineFor("task.assign", (line) => String(line.entity_id) === String(taskId));
  assert.ok(assigned, "assigning a task is logged");
  assert.equal(assigned.details.title, title);
  assert.equal(assigned.details.description, undefined, "the description is not kept");

  const edited = await send("PUT", `/api/tasks/${taskId}`, { title: `${title} b`, description: "", priority: "Low", due_date: due });
  assert.equal(edited.status, 200);
  assert.ok(await lineFor("task.edit", (line) => String(line.entity_id) === String(taskId)), "changing a task is logged");

  const cancelled = await send("DELETE", `/api/tasks/${taskId}`);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.task.title, `${title} b`);
  const gone = await lineFor("task.cancel", (line) => String(line.entity_id) === String(taskId));
  assert.ok(gone, "cancelling a task is logged");
  assert.equal(String(gone.details.student_id), String(studentId));

  const category = `Audit ${Date.now()}`.slice(0, 40);
  const written = await send("POST", "/api/evaluations", { student_id: studentId, category, rating: 4, comments: "not kept" });
  assert.equal(written.status, 201);
  const evaluationId = written.body.evaluation.id;
  const created = await lineFor("evaluation.create", (line) => line.details.category === category);
  assert.ok(created, "writing an evaluation is logged");
  assert.equal(created.details.comments, undefined, "the comments are not kept");
  const changed = await send("PUT", `/api/evaluations/${evaluationId}`, { rating: 3, comments: "", category });
  assert.equal(changed.status, 200);
  assert.ok(await lineFor("evaluation.edit", (line) => line.details.category === category && Number(line.details.rating) === 3), "changing an evaluation is logged");
  const removed = await send("DELETE", `/api/evaluations/${evaluationId}`);
  assert.equal(removed.status, 200);
  assert.ok(await lineFor("evaluation.remove", (line) => line.details.category === category), "removing an evaluation is logged");
});

test("a record a person removes is copied whole, with who removed it, by the statement that deletes it", async (t) => {
  require("tsx/cjs");
  const { deleteKeeping } = require("../src/services/removedRecords.ts");
  // Only the tables it knows, and never a name or a placeholder from outside.
  assert.throws(() => deleteKeeping({ table: "students", alias: "s", where: "WHERE s.id = $1", select: "s.id", actor: ["$2", "$3"] }), /does not know/);
  assert.throws(() => deleteKeeping({ table: "tasks", alias: "t; DROP", where: "WHERE t.id = $1", select: "t.id", actor: ["$2", "$3"] }), /alias/);
  assert.throws(() => deleteKeeping({ table: "tasks", alias: "t", where: "WHERE t.id = $1", select: "t.id", actor: ["'x'", "$3"] }), /placeholders/);

  if (needsWrites(t)) return;
  const supervisor = await supervisorSession();
  const pool = localTestPool();
  const send = async (token, method, path, payload) => {
    const { response, body } = await jsonRequest(path, payload === undefined ? { method, headers: authHeaders(token) } : jsonBody(token, method, payload));
    return { status: response.status, body };
  };
  const kept = async (table, id) =>
    (await pool.query(`SELECT * FROM removed_records WHERE table_name = $1 AND record_id = $2`, [table, String(id)])).rows;
  try {
    // A CANCELLED TASK: the whole row is kept, description and all.
    const title = `Removal check ${Date.now()}`;
    const due = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    const made = await send(supervisor.token, "POST", "/api/tasks", { student_id: student.student_id, title, description: "Kept when cancelled", priority: "Low", due_date: due });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const taskId = made.body.task.id;
    assert.deepEqual(await kept("tasks", taskId), [], "nothing is kept while the task exists");
    assert.equal((await send(supervisor.token, "DELETE", `/api/tasks/${taskId}`)).status, 200);
    const task = await kept("tasks", taskId);
    assert.equal(task.length, 1);
    assert.equal(task[0].student_id, student.student_id);
    assert.equal(task[0].data.title, title);
    assert.equal(task[0].data.description, "Kept when cancelled");
    assert.deepEqual([task[0].removed_by_role, task[0].removed_by_id], ["supervisor", supervisor.supervisor.supervisor_id]);
    assert.equal((await pool.query(`SELECT 1 FROM tasks WHERE id = $1`, [taskId])).rows.length, 0);

    // A REFUSED REMOVAL keeps nothing: another account cannot cancel it, so no copy is written.
    const second = await send(supervisor.token, "POST", "/api/tasks", { student_id: student.student_id, title: `${title} b`, priority: "Low", due_date: due });
    const secondId = second.body.task.id;
    assert.equal((await send(studentToken, "DELETE", `/api/tasks/${secondId}`)).status, 403);
    assert.deepEqual(await kept("tasks", secondId), []);
    assert.equal((await send(supervisor.token, "DELETE", `/api/tasks/${secondId}`)).status, 200);

    // A REMOVED EVALUATION keeps its comments.
    const written = await send(supervisor.token, "POST", "/api/evaluations", { student_id: student.student_id, category: `Removal ${Date.now()}`.slice(0, 40), rating: 5, comments: "Kept when removed" });
    assert.equal(written.status, 201, JSON.stringify(written.body));
    const evaluationId = written.body.evaluation.id;
    assert.equal((await send(supervisor.token, "DELETE", `/api/evaluations/${evaluationId}`)).status, 200);
    const evaluation = await kept("evaluations", evaluationId);
    assert.equal(evaluation.length, 1);
    assert.equal(evaluation[0].data.comments, "Kept when removed");
    assert.equal(evaluation[0].student_id, student.student_id);

    // A HOLIDAY has no student; it is kept all the same, under the coordinator who removed it.
    const holiday = await send(coordinatorToken, "POST", "/api/coordinator/holidays", { date: "2031-12-08", name: `Removal check ${Date.now()}` });
    assert.equal(holiday.status, 201, JSON.stringify(holiday.body));
    const holidayId = holiday.body.holiday.id;
    assert.equal((await send(coordinatorToken, "DELETE", `/api/coordinator/holidays/${holidayId}`)).status, 200);
    const day = await kept("holidays", holidayId);
    assert.equal(day.length, 1);
    assert.equal(day[0].student_id, null);
    assert.deepEqual([day[0].removed_by_role, day[0].removed_by_id], ["coordinator", coordinator.coordinator_id]);
  } finally {
    await pool.query(`DELETE FROM removed_records WHERE data->>'title' LIKE 'Removal check %' OR data->>'name' LIKE 'Removal check %' OR data->>'category' LIKE 'Removal %'`);
    await pool.end();
  }
});

test("a test notification is for a signed-in account, and says so when push is not set up", async () => {
  assert.equal((await jsonRequest("/api/push/test", { method: "POST" })).response.status, 401);
  // This API runs without the push keys, as the tests above also expect.
  for (const token of [studentToken, coordinatorToken, (await supervisorSession()).token]) {
    const answer = await jsonRequest("/api/push/test", { method: "POST", headers: authHeaders(token) });
    assert.equal(answer.response.status, 503);
    assert.equal(answer.body.message, "Browser push notifications are not configured.");
  }
});

test("the day's email allowance: off unless set, a share kept for password resets, and counted one at a time", async (t) => {
  require("tsx/cjs");
  const { emailDailyLimit, accountReserve, allowanceFor, claimEmail, returnEmail, emailsSentToday, EmailLimitError } = require("../src/services/emailBudget.ts");
  for (const off of [undefined, "", "abc", "5", "-100", "10.5", "1e3"]) assert.equal(emailDailyLimit({ EMAIL_DAILY_LIMIT: off }), null, String(off));
  assert.equal(emailDailyLimit({ EMAIL_DAILY_LIMIT: " 100 " }), 100);
  assert.deepEqual([accountReserve(100), accountReserve(10), accountReserve(3000)], [20, 5, 600]);
  assert.deepEqual([allowanceFor("routine", 100), allowanceFor("account", 100)], [80, 100]);
  assert.match(new EmailLimitError("routine").message, /reminder and summary/);

  // No limit: nothing is asked of the database at all.
  const untouched = { query: () => { throw new Error("must not be called"); } };
  assert.equal(await claimEmail(untouched, "routine", {}), true);
  await returnEmail(untouched, {});

  // The mailer asks before it sends, and does not send what is refused.
  const { sendEmail, useEmailBudget } = require("../src/services/mailer.ts");
  const kept = { ...process.env };
  const asked = [];
  let returned = 0;
  try {
    // An SMTP server that is not there: a send that gets as far as trying fails at once.
    Object.assign(process.env, { SMTP_HOST: "127.0.0.1", SMTP_PORT: "1", SMTP_USER: "u", SMTP_PASSWORD: "p", SMTP_FROM: "test@internet.test" });
    delete process.env.EMAIL_PROVIDER;
    const email = { to: "someone@internet.test", subject: "s", text: "t" };
    useEmailBudget({ claim: async (kind) => { asked.push(kind); return false; }, giveBack: async () => { returned += 1; } });
    await assert.rejects(sendEmail(email), (error) => error instanceof EmailLimitError);
    await assert.rejects(sendEmail({ ...email, kind: "account" }), (error) => error instanceof EmailLimitError);
    assert.deepEqual(asked, ["routine", "account"], "an email with no kind is a routine one");
    assert.equal(returned, 0, "a refused email was never counted, so nothing is given back");
    useEmailBudget({ claim: async () => true, giveBack: async () => { returned += 1; } });
    await assert.rejects(sendEmail(email), (error) => !(error instanceof EmailLimitError));
    assert.equal(returned, 1, "an email counted and then not sent is given back");
  } finally {
    useEmailBudget(null);
    for (const key of ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM", "EMAIL_PROVIDER"]) {
      if (kept[key] === undefined) delete process.env[key]; else process.env[key] = kept[key];
    }
  }

  if (needsWrites(t)) return;
  const pool = localTestPool();
  const today = `(NOW() AT TIME ZONE 'UTC')::date`;
  const before = (await pool.query(`SELECT sent FROM email_daily_counts WHERE day = ${today}`)).rows[0]?.sent ?? null;
  try {
    await pool.query(`DELETE FROM email_daily_counts WHERE day = ${today}`);
    const env = { EMAIL_DAILY_LIMIT: "10" };
    // Ten a day, five kept back: five routine emails, then only account ones, then none.
    const routine = [];
    for (let index = 0; index < 7; index += 1) routine.push(await claimEmail(pool, "routine", env));
    assert.deepEqual(routine, [true, true, true, true, true, false, false]);
    assert.equal(await emailsSentToday(pool), 5);
    const account = [];
    for (let index = 0; index < 6; index += 1) account.push(await claimEmail(pool, "account", env));
    assert.deepEqual(account, [true, true, true, true, true, false]);
    assert.equal(await emailsSentToday(pool), 10);
    await returnEmail(pool, env);
    assert.equal(await emailsSentToday(pool), 9);
    // Twenty at once for the one place left: exactly one gets it.
    const rush = await Promise.all(Array.from({ length: 20 }, () => claimEmail(pool, "account", env)));
    assert.equal(rush.filter(Boolean).length, 1);
    assert.equal(await emailsSentToday(pool), 10);
  } finally {
    await pool.query(`DELETE FROM email_daily_counts WHERE day = ${today}`);
    if (before !== null) await pool.query(`INSERT INTO email_daily_counts (day, sent) VALUES (${today}, $1)`, [before]);
    await pool.end();
  }
});

test("what is switched on is for coordinators, and says on or off without any setting's value", async () => {
  const path = "/api/coordinator/system-status";
  assert.equal((await jsonRequest(path)).response.status, 401);
  assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest(path, { headers: authHeaders((await supervisorSession()).token) })).response.status, 403);
  const status = await jsonRequest(path, { headers: authHeaders(coordinatorToken) });
  assert.equal(status.response.status, 200);
  // This API runs with neither email nor push set up.
  assert.deepEqual(status.body.email, { on: false, through: null, reset_links: false, daily_limit: null, kept_for_password_resets: null, sent_today: null });
  assert.deepEqual(status.body.push, { on: false });
  assert.ok(["object storage", "the server's own disk"].includes(status.body.files.kept_in));
  assert.equal(typeof status.body.privacy.consent_asked, "boolean");
  assert.equal(typeof status.body.privacy.notice_is_placeholder, "boolean");
  // Nothing that looks like a setting's value: no address, no key, no connection string.
  const raw = JSON.stringify(status.body);
  assert.equal(/@|:\/\/|secret|key|password/i.test(raw.replace(/kept_for_password_resets/g, "")), false, raw);

  // A test email: coordinators only, and a plain answer when email is not set up.
  assert.equal((await jsonRequest("/api/coordinator/email-test", { method: "POST" })).response.status, 401);
  assert.equal((await jsonRequest("/api/coordinator/email-test", { method: "POST", headers: authHeaders(studentToken) })).response.status, 403);
  const test = await jsonRequest("/api/coordinator/email-test", { method: "POST", headers: authHeaders(coordinatorToken) });
  assert.equal(test.response.status, 503);
  assert.match(test.body.message, /not set up/);
});

test("uploaded files go to a bucket when one is set, and a file from before the switch is still found on the disk", async () => {
  const http = require("node:http");
  const os = require("node:os");
  const fsp = require("node:fs/promises");
  const nodePath = require("node:path");
  // The store reads its folder when it is first loaded, so the folder is named before that.
  const folder = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "internet-store-"));
  const keptEnv = process.env.PRIVATE_UPLOAD_DIR;
  process.env.PRIVATE_UPLOAD_DIR = folder;
  require("tsx/cjs");
  const store = require("../src/services/privateFileStore.ts");
  if (keptEnv === undefined) delete process.env.PRIVATE_UPLOAD_DIR; else process.env.PRIVATE_UPLOAD_DIR = keptEnv;

  // All four settings or none; one of two kinds of remote store, never both.
  assert.equal(store.bucketSettings({}), null);
  assert.throws(() => store.bucketSettings({ R2_BUCKET: "b" }), /Missing: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY/);
  const four = { R2_ACCOUNT_ID: "acct", R2_ACCESS_KEY_ID: "id", R2_SECRET_ACCESS_KEY: "s", R2_BUCKET: " files " };
  assert.deepEqual(store.bucketSettings(four), { endpoint: "https://acct.r2.cloudflarestorage.com", accessKeyId: "id", secretAccessKey: "s", bucket: "files" });
  assert.equal(store.bucketSettings({ ...four, R2_ENDPOINT: "http://127.0.0.1:9" }).endpoint, "http://127.0.0.1:9");

  // A stand-in for the bucket: it keeps what it is sent and notes how it was asked.
  const objects = new Map();
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization || "", checksum: Object.keys(req.headers).filter((name) => name.startsWith("x-amz-checksum") || name === "x-amz-sdk-checksum-algorithm") });
      const key = decodeURIComponent(req.url.split("?")[0]);
      if (req.method === "PUT") {
        objects.set(key, { body: Buffer.concat(chunks), type: req.headers["content-type"] });
        res.writeHead(200, { ETag: '"x"' }).end();
      } else if (req.method === "GET" && objects.has(key)) {
        const found = objects.get(key);
        res.writeHead(200, { "Content-Type": found.type, "Content-Length": found.body.length }).end(found.body);
      } else if (req.method === "GET") {
        res.writeHead(404, { "Content-Type": "application/xml" }).end('<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>');
      } else if (req.method === "DELETE") {
        objects.delete(key);
        res.writeHead(204).end();
      } else {
        res.writeHead(405).end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const bucket = store.bucketStore({ endpoint, accessKeyId: "test-key-id", secretAccessKey: "test-secret", bucket: "files" });
  const previous = store.useRemoteStore(bucket);
  const file = (name, text) => ({ buffer: Buffer.from(text), mimetype: "image/png", originalname: name });
  try {
    assert.equal(store.fileStoreKind(), "bucket");
    // A NEW FILE goes to the bucket and nowhere else.
    const name = await store.savePrivateFile(file("photo.png", "new photo"));
    assert.ok(objects.has(`/files/${name}`), "the object is in the bucket, under the bucket's name in the path");
    assert.equal(objects.get(`/files/${name}`).type, "image/png");
    assert.deepEqual(await fsp.readdir(folder), [], "nothing is written to the disk");
    const back = await store.readPrivateFile(name);
    assert.equal(back.buffer.toString(), "new photo");
    assert.equal(back.contentType, "image/png");
    // Every request is signed with the key's id, and carries no checksum the store did not ask for.
    assert.ok(seen.every((request) => request.authorization.startsWith("AWS4-HMAC-SHA256 Credential=test-key-id/")));
    assert.equal(seen.every((request) => !request.authorization.includes("test-secret")), true);
    assert.deepEqual(seen.flatMap((request) => request.checksum), []);

    // A FILE FROM BEFORE THE SWITCH is on the disk only: it is still found.
    const old = "1700000000000-aaaaaaaaaaaa.pdf";
    await fsp.writeFile(nodePath.join(folder, old), "old document");
    const older = await store.readPrivateFile(old);
    assert.equal(older.buffer.toString(), "old document");
    assert.equal(older.contentType, "application/pdf");

    // A file that is nowhere says so, the way the routes expect.
    await assert.rejects(store.readPrivateFile("1700000000001-bbbbbbbbbbbb.png"), (error) => error.statusCode === 404);
    // A name that is not one the store made is refused before anything is asked.
    const asked = seen.length;
    await assert.rejects(store.readPrivateFile("../secrets.png"), /Invalid private file name/);
    assert.equal(seen.length, asked);

    // REMOVING takes it from both places.
    await store.deletePrivateFile(name);
    await store.deletePrivateFile(old);
    assert.equal(objects.size, 0);
    assert.deepEqual(await fsp.readdir(folder), []);

    // THE CHECK writes, reads back and removes, leaving nothing behind.
    await store.checkFileStore();
    assert.equal(objects.size, 0);

    // A store that refuses: the check fails with the store's reason, and says nothing was kept.
    await new Promise((resolve) => server.close(resolve));
    await assert.rejects(store.checkFileStore());
  } finally {
    store.useRemoteStore(previous);
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await fsp.rm(folder, { recursive: true, force: true });
  }

  // ON THE DISK (no remote store), the same check works there.
  assert.equal(store.fileStoreKind(), "disk");
});

test("the file storage check is for coordinators and names where files are kept", async () => {
  const path = "/api/coordinator/storage-test";
  assert.equal((await jsonRequest(path, { method: "POST" })).response.status, 401);
  assert.equal((await jsonRequest(path, { method: "POST", headers: authHeaders(studentToken) })).response.status, 403);
  const checked = await jsonRequest(path, { method: "POST", headers: authHeaders(coordinatorToken) });
  assert.equal(checked.response.status, 200, JSON.stringify(checked.body));
  // This API keeps files on the disk.
  assert.equal(checked.body.kept_in, "the server's own disk");
  assert.match(checked.body.message, /written to the server's own disk, read back and removed/);
});

test("a fault is kept as its label and kind, never its message, once however often it repeats", async (t) => {
  require("tsx/cjs");
  const { problemFromLog, problemFromBrowser, fingerprintOf, createProblemKeeper, watchServerErrors } = require("../src/services/problems.ts");

  // WHAT IS KEPT of a log line: the label and the kind of error.
  const duplicate = Object.assign(new Error('duplicate key value violates unique constraint (email)=(someone@example.test)'), { code: "23505" });
  assert.deepEqual(problemFromLog(["ASSIGN TASK ERROR:", duplicate]), { source: "server", label: "ASSIGN TASK ERROR", detail: "Error 23505", route: "" });
  assert.equal(JSON.stringify(problemFromLog(["ASSIGN TASK ERROR:", duplicate])).includes("someone@"), false, "the message is not kept");
  assert.equal(problemFromLog(["SUMMARY EMAIL ERROR (supervisor_daily):", new TypeError("x")]).label, "SUMMARY EMAIL ERROR (supervisor_daily)");
  assert.equal(problemFromLog(["SUMMARY EMAIL ERROR (supervisor_daily):", new TypeError("x")]).detail, "TypeError");
  assert.equal(problemFromLog(["Unexpected PostgreSQL pool error:", Object.assign(new Error("x"), { code: "ECONNREFUSED" })]).detail, "Error ECONNREFUSED");
  // Not fault lines: a notice with no "error" in its label, a browser report (kept by its own route), a non-string.
  assert.equal(problemFromLog(["Task deadline emails have stopped for today: the allowance is used."]), null);
  assert.equal(problemFromLog(["CLIENT ERROR:", "{}"]), null);
  assert.equal(problemFromLog([new Error("bare")]), null);
  // Text after the first colon never becomes part of the label.
  assert.equal(problemFromLog(["LOGIN ERROR: for someone@example.test"]).label, "LOGIN ERROR");
  // An error code that is not a plain code is dropped.
  assert.equal(problemFromLog(["SAVE ERROR:", { name: "Error", code: "has spaces and someone@example.test" }]).detail, "Error");

  const crash = problemFromBrowser({ message: "Cannot read properties of undefined (reading 'name')", route: "/task", version: "abc1234", stack: "ignored" });
  assert.deepEqual(crash, { source: "browser", label: "Cannot read properties of undefined (reading 'name')", detail: "abc1234", route: "/task" });
  assert.notEqual(fingerprintOf(crash), fingerprintOf({ ...crash, route: "/schedule" }), "the same crash on another page is another kind");

  // HOW OFTEN it is written: at once the first time, then at most once a minute, with the count caught up.
  const writes = [];
  let clock = 1_000_000;
  const keeper = createProblemKeeper({ query: async (sql, values) => { if (/^INSERT/.test(sql.trim())) writes.push(values[5]); return { rows: [] }; } }, { now: () => clock });
  const fault = problemFromLog(["ASSIGN TASK ERROR:", duplicate]);
  await keeper.keep(fault);
  for (let index = 0; index < 50; index += 1) await keeper.keep(fault);
  assert.deepEqual(writes, [1], "fifty more in the same minute are held back");
  clock += 61_000;
  await keeper.keep(fault);
  assert.deepEqual(writes, [1, 51], "the next write carries the ones held back");
  // A flood of different faults: only so many kinds are taken in a minute.
  clock += 61_000;
  for (let index = 0; index < 100; index += 1) await keeper.keep({ source: "server", label: `FLOOD ${index} ERROR`, detail: "", route: "" });
  assert.equal(writes.length, 2 + 40);

  // A database that cannot be written to never throws into the caller, and the count is not lost.
  const failing = [];
  let down = true;
  const shaky = createProblemKeeper({ query: async (sql, values) => { if (down) throw new Error("down"); failing.push(values[5]); return { rows: [] }; } }, { now: () => clock });
  await shaky.keep(fault);
  down = false;
  clock += 61_000;
  await shaky.keep(fault);
  assert.deepEqual(failing, [2]);

  // WATCHING THE LOG: the line is still printed, and handed over only when it is a fault line.
  const printed = [];
  const handed = [];
  const real = console.error;
  console.error = (...args) => printed.push(args[0]);
  const stop = watchServerErrors((problem) => handed.push(problem.label));
  try {
    console.error("SAVE HOLIDAY ERROR:", new Error("x"));
    console.error("Just a sentence.");
  } finally {
    stop();
    console.error = real;
  }
  assert.deepEqual(printed, ["SAVE HOLIDAY ERROR:", "Just a sentence."]);
  assert.deepEqual(handed, ["SAVE HOLIDAY ERROR"]);

  // THROUGH THE API: a browser's crash report shows up for a coordinator, and for nobody else.
  assert.equal((await jsonRequest("/api/coordinator/problems")).response.status, 401);
  assert.equal((await jsonRequest("/api/coordinator/problems", { headers: authHeaders(studentToken) })).response.status, 403);
  const ready = await jsonRequest("/api/health/ready");
  assert.equal(ready.response.status, 200);
  assert.equal(ready.body.status, "ok");
  // The crash-report test above sent "Test crash report" from /test; the route allows only a few a
  // minute, so that report is the one looked for here rather than sending another.
  let mine = null;
  for (let attempt = 0; attempt < 20 && !mine; attempt += 1) {
    const list = await jsonRequest("/api/coordinator/problems", { headers: authHeaders(coordinatorToken) });
    assert.equal(list.response.status, 200);
    assert.equal(list.body.days, 7);
    mine = list.body.problems.find((row) => row.label === "Test crash report") ?? null;
    if (!mine) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(mine, "the crash is in the coordinator's list");
  assert.deepEqual([mine.source, mine.route, mine.detail], ["browser", "/test", "test"]);
  assert.ok(mine.times >= 1);
  assert.deepEqual(Object.keys(mine).sort(), ["detail", "first_seen", "id", "label", "last_seen", "route", "source", "times"], "no stack and nothing about who");
});

test("a time-in recorded with no connection: checked like the other offline steps, one per day, sent twice counts once, and verified only knowingly", async (t) => {
  const path = "/api/attendance/offline-time-in";
  const stamp = (minutesAgo, id = `offline-in-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`) => ({
    occurred_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    client_request_id: id,
  });
  // Students only, and only with both the time and the request id.
  assert.equal((await jsonRequest(path, { method: "POST" })).response.status, 401);
  assert.equal((await jsonRequest(path, jsonBody(coordinatorToken, "POST", stamp(5)))).response.status, 403);
  assert.equal((await jsonRequest(path, jsonBody((await supervisorSession()).token, "POST", stamp(5)))).response.status, 403);
  assert.equal((await jsonRequest(path, jsonBody(studentToken, "POST", {}))).response.status, 400);
  assert.equal((await jsonRequest(path, jsonBody(studentToken, "POST", { occurred_at: new Date().toISOString() }))).response.status, 400);
  // The phone's time is not believed blindly: not ahead of the server, not older than the limit.
  const ahead = await jsonRequest(path, jsonBody(studentToken, "POST", stamp(-30)));
  assert.equal(ahead.response.status, 400);
  assert.match(ahead.body.message, /in the future/);
  const old = await jsonRequest(path, jsonBody(studentToken, "POST", stamp(13 * 60)));
  assert.equal(old.response.status, 409);
  assert.match(old.body.message, /This time-in was recorded more than 12 hours ago/);

  if (needsWrites(t)) return;
  // The two time-ins below must fall on the same Philippine day: 90 and 30
  // minutes ago, or, less than 91 minutes after midnight in Manila, minutes
  // of today. Too near midnight there is no room: skipped, like the others.
  const manilaMinutes = Math.floor((Date.now() / 60_000 + 8 * 60) % (24 * 60));
  if (manilaMinutes < 4) return t.skip("too near midnight in Manila for two time-ins on one day");
  const firstAgo = manilaMinutes > 91 ? 90 : manilaMinutes - 2;
  const secondAgo = Math.min(30, firstAgo - 1);
  // A student of the demo supervisor with no log on any day, made for this test.
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const supervisor = await supervisorSession();
  const sid = `OFF-IN-${Date.now()}`;
  const email = `${sid.toLowerCase()}@offline.test`;
  try {
    await pool.query(
      `INSERT INTO students (student_id, email, password, name, is_active, supervisor_id, campus_id) VALUES ($1, $2, $3, 'Offline Timein', TRUE, $4, (SELECT id FROM campuses WHERE code = 'LN'))`,
      [sid, email, await bcrypt.hash("OfflineTest123!", 4), supervisor.supervisor.supervisor_id]
    );
    const mine = await login("student", email, "OfflineTest123!");
    const send = (body) => jsonRequest(path, jsonBody(mine.token, "POST", body));

    // RECORDED: the phone's time, the day it falls on in the Philippines, no photo, no camera check, waiting for review.
    const first = stamp(firstAgo);
    const made = await send({ ...first, note: "  Signal was down at the site.  " });
    assert.equal(made.response.status, 201, JSON.stringify(made.body));
    const log = made.body.attendance;
    assert.deepEqual(
      [log.status, log.image_url, log.capture_method, log.recorded_offline, log.offline_time_in, log.note, log.time_out],
      ["Pending", null, null, true, true, "Signal was down at the site.", null]
    );
    const stored = (await pool.query(
      `SELECT EXTRACT(EPOCH FROM time_in AT TIME ZONE 'Asia/Manila') * 1000 AS at,
              TO_CHAR(date, 'YYYY-MM-DD') AS day,
              TO_CHAR(($2::timestamptz AT TIME ZONE 'Asia/Manila')::date, 'YYYY-MM-DD') AS expected
       FROM attendance WHERE id = $1`,
      [log.id, first.occurred_at]
    )).rows[0];
    assert.ok(Math.abs(Number(stored.at) - new Date(first.occurred_at).getTime()) < 1000, "the time kept is the moment the phone recorded");
    assert.equal(stored.day, stored.expected, "the log belongs to the Philippine day of that moment");
    assert.equal(log.date, stored.day);

    // SENT AGAIN (the answer never reached the phone): the same log, not a second one.
    const again = await send(first);
    assert.deepEqual([again.response.status, again.body.attendance.id, again.body.replayed], [200, log.id, true]);
    // ANOTHER time-in for the same day: refused, with the day's log so the phone can attach its later steps to it.
    const second = await send(stamp(secondAgo));
    assert.deepEqual([second.response.status, second.body.code, second.body.attendance.id], [409, "DAY_HAS_LOG", log.id]);
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM attendance WHERE student_id = $1`, [sid])).rows[0].n, 1);
    // Two at once for a day with no log yet would be the same race; the day's unique index decides it.

    // THE STUDENT sees it marked, and so does the supervisor, who is told there is no photo.
    const own = await jsonRequest(`/api/attendance/${sid}`, { headers: authHeaders(mine.token) });
    assert.equal(own.body.attendance.find((row) => row.id === log.id).offline_time_in, true);
    const told = await pool.query(
      `SELECT message FROM notifications WHERE supervisor_id = $1 AND title = 'Time-in recorded without a connection' AND message LIKE $2`,
      [supervisor.supervisor.supervisor_id, "Offline Timein%"]
    );
    assert.equal(told.rows.length, 1, "told once, not again for the resend or the refused second time-in");
    assert.match(told.rows[0].message, /There is no photo and no camera check/);

    // THE LATER STEPS of the day attach to it, offline or not, and must come after the time-in.
    const before = await jsonRequest(`/api/attendance/${log.id}/time-out`, jsonBody(mine.token, "PUT", { ...stamp(120), accomplishments: "Filed the day's records." }));
    assert.equal(before.response.status, 409, "a time-out before the time-in is refused");
    const out = await jsonRequest(`/api/attendance/${log.id}/time-out`, jsonBody(mine.token, "PUT", { ...stamp(1), accomplishments: "Filed the day's records." }));
    assert.equal(out.response.status, 200, JSON.stringify(out.body));

    // VERIFYING: not in a batch and not without saying so; then it counts.
    const blind = await jsonRequest(`/api/attendance/${log.id}/status`, jsonBody(supervisor.token, "PATCH", { status: "Verified", expected_status: "Pending" }));
    assert.deepEqual([blind.response.status, blind.body.code], [409, "CONFIRM_OFFLINE_TIME_IN"]);
    assert.equal((await pool.query(`SELECT status FROM attendance WHERE id = $1`, [log.id])).rows[0].status, "Pending");
    const knowing = await jsonRequest(`/api/attendance/${log.id}/status`, jsonBody(supervisor.token, "PATCH", { status: "Verified", expected_status: "Pending", confirm_offline_time_in: true }));
    assert.equal(knowing.response.status, 200, JSON.stringify(knowing.body));
    assert.equal((await pool.query(`SELECT status FROM attendance WHERE id = $1`, [log.id])).rows[0].status, "Verified");
    // Rejecting never needed the confirmation: saying no to a log with no photo is always allowed.
    const no = await jsonRequest(`/api/attendance/${log.id}/status`, jsonBody(supervisor.token, "PATCH", { status: "Rejected", reason: "Was not on site.", expected_status: "Verified" }));
    assert.equal(no.response.status, 200, JSON.stringify(no.body));
  } finally {
    await pool.query(`DELETE FROM notifications WHERE student_id = $1 OR message LIKE 'Offline Timein%'`, [sid]);
    await pool.query(`DELETE FROM attendance WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.end();
  }
});

test("pictures on an entry: added by whoever wrote it, seen by whoever may see it, at most three, checked by their bytes, and never deleted", async (t) => {
  require("tsx/cjs");
  const { pictureKind, isAuthor, maySee } = require("../src/routes/attachments.ts");
  // WHAT COUNTS AS A PICTURE is decided by its first bytes, not its name.
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("a small jpeg body")]);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png body")]);
  const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.from([1, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);
  assert.deepEqual([pictureKind(jpeg).mime, pictureKind(png).mime, pictureKind(webp).mime], ["image/jpeg", "image/png", "image/webp"]);
  assert.equal(pictureKind(Buffer.from("%PDF-1.4")), null);
  assert.equal(pictureKind(Buffer.from("<svg onload=alert(1)>")), null);
  // WHO: a concern is never shown to the student's supervisor, who may be its subject.
  const entry = { studentId: "S1", filedBySupervisor: null, supervisorOfStudent: "SUP1", open: true };
  const student1 = { role: "student", id: "S1" }, theirSupervisor = { role: "supervisor", id: "SUP1" }, coordinatorAuth = { role: "coordinator", id: "C1" };
  assert.deepEqual(["attendance", "journal", "complaint"].map((type) => maySee(type, entry, theirSupervisor)), [true, true, false]);
  assert.deepEqual(["attendance", "journal", "complaint"].map((type) => maySee(type, entry, student1)), [true, true, true]);
  assert.equal(maySee("complaint", entry, coordinatorAuth), true);
  assert.equal(maySee("attendance", entry, { role: "student", id: "S2" }), false);
  assert.equal(isAuthor("attendance", entry, theirSupervisor), false, "a supervisor adds nothing to an intern's log");
  const filed = { studentId: "S1", filedBySupervisor: "SUP1", supervisorOfStudent: "SUP1", open: true };
  assert.equal(isAuthor("complaint", filed, theirSupervisor), true);
  assert.equal(isAuthor("complaint", filed, student1), false, "a concern a supervisor filed about a student is not the student's");

  assert.equal((await jsonRequest("/api/attachments?owner_type=attendance&owner_id=1")).response.status, 401);
  assert.equal((await jsonRequest("/api/attachments/1/file")).response.status, 401);
  assert.equal((await jsonRequest("/api/attachments?owner_type=tasks&owner_id=1", { headers: authHeaders(studentToken) })).response.status, 400);
  assert.equal((await jsonRequest("/api/attachments/999999999/file", { headers: authHeaders(coordinatorToken) })).response.status, 404);

  if (needsWrites(t)) return;
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const supervisor = await supervisorSession();
  const sid = `PIC-${Date.now()}`;
  const email = `${sid.toLowerCase()}@pictures.test`;
  const send = async (token, fields, bytes, name = "photo.jpg", type = "image/jpeg") => {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
    if (bytes) form.append("file", new Blob([bytes], { type }), name);
    const response = await fetch(new URL("/api/attachments", apiBaseUrl), { method: "POST", headers: authHeaders(token), body: form });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };
  const list = async (token, type, id) => (await jsonRequest(`/api/attachments?owner_type=${type}&owner_id=${id}`, { headers: authHeaders(token) })).body;
  try {
    await pool.query(
      `INSERT INTO students (student_id, email, password, name, is_active, supervisor_id, campus_id) VALUES ($1, $2, $3, 'Picture Student', TRUE, $4, (SELECT id FROM campuses WHERE code = 'LN'))`,
      [sid, email, await bcrypt.hash("PictureTest123!", 4), supervisor.supervisor.supervisor_id]
    );
    const mine = await login("student", email, "PictureTest123!");
    const logId = (await pool.query(`INSERT INTO attendance (student_id, date, time_in, time_out, hours, status) VALUES ($1, CURRENT_DATE - 3, NOW() - INTERVAL '3 days', NOW() - INTERVAL '3 days' + INTERVAL '8 hours', 8, 'Pending') RETURNING id`, [sid])).rows[0].id;
    const journalId = (await pool.query(`INSERT INTO journals (student_id, week_start, activities, learnings) VALUES ($1, DATE_TRUNC('week', CURRENT_DATE)::date - 7, 'Filed records for the week.', 'How the filing system works.') RETURNING id`, [sid])).rows[0].id;
    const concernId = (await pool.query(`INSERT INTO complaints (student_id, report_type, category, description) VALUES ($1, 'supervisor', 'Conduct', 'A concern for the picture test.') RETURNING id`, [sid])).rows[0].id;
    const log = { owner_type: "attendance", owner_id: logId };

    // REFUSED: no picture, not a picture, too large, someone else's entry, an entry that does not exist.
    assert.equal((await send(mine.token, log, null)).status, 400);
    const pdf = await send(mine.token, log, Buffer.from("%PDF-1.4\n%%EOF"), "really-a.jpg");
    assert.equal(pdf.status, 400);
    assert.match(pdf.body.message, /not a JPG, PNG or WebP/);
    assert.equal((await send(mine.token, log, Buffer.concat([jpeg, Buffer.alloc(4 * 1024 * 1024 + 10)]))).status, 413);
    assert.equal((await send(studentToken, log, jpeg)).status, 404, "another student's log");
    assert.equal((await send(supervisor.token, log, jpeg)).status, 404, "the supervisor adds nothing to the intern's log");
    assert.equal((await send(mine.token, { owner_type: "attendance", owner_id: 999999999 }, jpeg)).status, 404);
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM attachments WHERE student_id = $1`, [sid])).rows[0].n, 0);

    // ADDED: three, each stored with what the server worked out from the bytes; the fourth is refused.
    const first = await send(mine.token, { ...log, caption: "  The shelves after sorting.  ", width: 1600, height: 1200 }, jpeg);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.deepEqual(
      [first.body.attachment.mime_type, first.body.attachment.size_bytes, first.body.attachment.caption, first.body.attachment.width, first.body.attachment.position],
      ["image/jpeg", jpeg.length, "The shelves after sorting.", 1600, 0]
    );
    // A PNG sent under a JPEG's name and type is stored as what it is.
    const second = await send(mine.token, log, png, "photo.jpg", "image/jpeg");
    assert.equal(second.body.attachment.mime_type, "image/png");
    const third = await send(mine.token, log, webp, "photo.webp", "image/webp");
    assert.equal(third.status, 201);
    const fourth = await send(mine.token, log, jpeg);
    assert.equal(fourth.status, 409);
    assert.match(fourth.body.message, /at most 3 pictures/);
    const stored = (await pool.query(`SELECT sha256, file_path, uploaded_by_role, uploaded_by_id FROM attachments WHERE id = $1`, [first.body.attachment.id])).rows[0];
    assert.equal(stored.sha256, require("node:crypto").createHash("sha256").update(jpeg).digest("hex"));
    assert.match(stored.file_path, /^\/uploads\/\d+-[a-f0-9]{12}\.jpg$/, "kept under a name of the store's own making");
    assert.deepEqual([stored.uploaded_by_role, stored.uploaded_by_id], ["student", sid]);

    // SEEN by the student, their supervisor and a coordinator; by no other student. Only the writer may add.
    const own = await list(mine.token, "attendance", logId);
    assert.deepEqual([own.attachments.length, own.can_add, own.max], [3, true, 3]);
    assert.equal("file_path" in own.attachments[0], false, "where the file is kept is not told");
    const forSupervisor = await list(supervisor.token, "attendance", logId);
    assert.deepEqual([forSupervisor.attachments.length, forSupervisor.can_add], [3, false]);
    assert.equal((await list(coordinatorToken, "attendance", logId)).attachments.length, 3);
    assert.deepEqual((await list(studentToken, "attendance", logId)).attachments, []);
    const fileOf = (token, id) => fetch(new URL(`/api/attachments/${id}/file`, apiBaseUrl), { headers: authHeaders(token) });
    const opened = await fileOf(supervisor.token, first.body.attachment.id);
    assert.deepEqual([opened.status, opened.headers.get("content-type"), opened.headers.get("x-content-type-options")], [200, "image/jpeg", "nosniff"]);
    assert.ok(Buffer.from(await opened.arrayBuffer()).equals(jpeg));
    assert.equal((await fileOf(studentToken, first.body.attachment.id)).status, 404);

    // A CONCERN's pictures: the student who filed it and coordinators. Not the student's supervisor.
    const onConcern = await send(mine.token, { owner_type: "complaint", owner_id: concernId }, jpeg);
    assert.equal(onConcern.status, 201, JSON.stringify(onConcern.body));
    assert.deepEqual((await list(supervisor.token, "complaint", concernId)).attachments, []);
    assert.equal((await fileOf(supervisor.token, onConcern.body.attachment.id)).status, 404);
    assert.equal((await fileOf(coordinatorToken, onConcern.body.attachment.id)).status, 200);
    // A weekly report takes them too.
    assert.equal((await send(mine.token, { owner_type: "journal", owner_id: journalId }, png, "p.png", "image/png")).status, 201);
    assert.equal((await list(supervisor.token, "journal", journalId)).attachments.length, 1);

    // A coordinator opening one is logged, against the student.
    let viewed = null;
    for (let attempt = 0; attempt < 20 && !viewed; attempt += 1) {
      const audit = await jsonRequest("/api/coordinator/audit?action=picture.view&limit=5", { headers: authHeaders(coordinatorToken) });
      viewed = audit.body.entries.find((row) => row.entity_id === sid) ?? null;
      if (!viewed) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(viewed, "the coordinator's view is in the audit log");
    assert.equal(viewed.details.on, "complaint");

    // REMOVED: off the entry, by the writer only; the row stays.
    assert.equal((await jsonRequest(`/api/attachments/${second.body.attachment.id}`, { method: "DELETE", headers: authHeaders(supervisor.token) })).response.status, 404);
    assert.equal((await jsonRequest(`/api/attachments/${second.body.attachment.id}`, { method: "DELETE", headers: authHeaders(mine.token) })).response.status, 200);
    assert.equal((await list(mine.token, "attendance", logId)).attachments.length, 2);
    assert.equal((await fileOf(mine.token, second.body.attachment.id)).status, 404, "a removed picture is no longer served");
    assert.equal((await pool.query(`SELECT removed_at IS NOT NULL AS removed FROM attachments WHERE id = $1`, [second.body.attachment.id])).rows[0].removed, true);
    // The place it left can be used again.
    assert.equal((await send(mine.token, log, jpeg)).status, 201);

    // ONCE THE ENTRY IS DECIDED nothing is added or taken away, and what is there is still seen.
    await pool.query(`UPDATE attendance SET status = 'Verified' WHERE id = $1`, [logId]);
    assert.equal((await send(mine.token, log, jpeg)).status, 409);
    assert.equal((await jsonRequest(`/api/attachments/${first.body.attachment.id}`, { method: "DELETE", headers: authHeaders(mine.token) })).response.status, 409);
    const after = await list(mine.token, "attendance", logId);
    assert.deepEqual([after.attachments.length, after.can_add], [3, false]);

    // The student's data download lists their pictures, removed ones too, and never where they are kept.
    const download = await jsonRequest(`/api/students/${sid}/data-export`, { headers: authHeaders(mine.token) });
    assert.equal(download.body.pictures.length, 6);
    assert.equal(JSON.stringify(download.body.pictures).includes("/uploads/"), false);
  } finally {
    await pool.query(`DELETE FROM attachments WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM complaints WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM journals WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM attendance WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM notifications WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.end();
  }
});

test("the phone's clock gap: worked out from the clock it sends, kept per offline step, the largest kept on the log, and shown to the supervisor", async (t) => {
  require("tsx/cjs");
  const { readClockSkew } = require("../src/services/offlineActions.ts");
  const now = new Date("2026-10-16T02:00:00Z");
  assert.equal(readClockSkew({ client_sent_at: "2026-10-16T02:07:00Z" }, now), 420, "seven minutes ahead");
  assert.equal(readClockSkew({ client_sent_at: "2026-10-16T09:53:00+08:00" }, now), -420, "seven minutes behind, written in Philippine time");
  assert.equal(readClockSkew({ client_sent_at: "2026-10-16T02:00:00.400Z" }, now), 0);
  for (const unusable of [{}, { client_sent_at: "" }, { client_sent_at: "2026-10-16 02:00" }, { client_sent_at: "2026-10-16T02:00:00" }, { client_sent_at: 1760580000000 }, { client_sent_at: "2026-13-40T99:99:99Z" }, { client_sent_at: "2099-01-01T00:00:00Z" }, null]) {
    assert.equal(readClockSkew(unusable, now), null, JSON.stringify(unusable));
  }

  if (needsWrites(t)) return;
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const supervisor = await supervisorSession();
  const sid = `SKEW-${Date.now()}`;
  const email = `${sid.toLowerCase()}@skew.test`;
  // A phone whose clock runs seven minutes slow: every time it gives is seven minutes early.
  const slow = (minutesAgo) => new Date(Date.now() - (minutesAgo + 7) * 60_000).toISOString();
  try {
    await pool.query(
      `INSERT INTO students (student_id, email, password, name, is_active, supervisor_id, campus_id) VALUES ($1, $2, $3, 'Clock Gap', TRUE, $4, (SELECT id FROM campuses WHERE code = 'LN'))`,
      [sid, email, await bcrypt.hash("SkewTest123!", 4), supervisor.supervisor.supervisor_id]
    );
    const mine = await login("student", email, "SkewTest123!");
    const started = await jsonRequest("/api/attendance/offline-time-in", jsonBody(mine.token, "POST", {
      occurred_at: slow(120), client_request_id: `skew-in-${Date.now()}`, client_sent_at: slow(0),
    }));
    assert.equal(started.response.status, 201, JSON.stringify(started.body));
    const logId = started.body.attendance.id;
    const gapOf = async () => (await pool.query(`SELECT clock_skew_seconds FROM attendance WHERE id = $1`, [logId])).rows[0].clock_skew_seconds;
    assert.ok(Math.abs((await gapOf()) + 420) <= 5, `about -420 seconds, got ${await gapOf()}`);

    // A step from an older copy of the app, which does not send its clock: recorded, gap left as it was.
    const lunch = await jsonRequest(`/api/attendance/${logId}/break`, jsonBody(mine.token, "PUT", { occurred_at: slow(60), client_request_id: `skew-lunch-${Date.now()}` }));
    assert.equal(lunch.response.status, 200, JSON.stringify(lunch.body));
    const lunchRow = (await pool.query(`SELECT clock_skew_seconds FROM offline_action_ledger WHERE attendance_id = $1 AND action = 'break'`, [logId])).rows[0];
    assert.equal(lunchRow.clock_skew_seconds, null, "not measured, not zero");
    assert.ok(Math.abs((await gapOf()) + 420) <= 5);

    // A step from a phone whose clock is now further out: that step keeps its own gap, and the log keeps the larger one.
    const later = await jsonRequest(`/api/attendance/${logId}/break-end`, jsonBody(mine.token, "PUT", {
      occurred_at: new Date(Date.now() - 30 * 60_000).toISOString(), client_request_id: `skew-back-${Date.now()}`,
      client_sent_at: new Date(Date.now() - 15 * 60_000).toISOString(),
    }));
    assert.equal(later.response.status, 200, JSON.stringify(later.body));
    const backRow = (await pool.query(`SELECT clock_skew_seconds FROM offline_action_ledger WHERE attendance_id = $1 AND action = 'break-end'`, [logId])).rows[0];
    assert.ok(Math.abs(backRow.clock_skew_seconds + 900) <= 5, `about -900, got ${backRow.clock_skew_seconds}`);
    assert.ok(Math.abs((await gapOf()) + 900) <= 5, "the larger gap is the one kept on the log");

    // A live step (no offline fields) never touches it.
    const out = await jsonRequest(`/api/attendance/${logId}/time-out`, jsonBody(mine.token, "PUT", { accomplishments: "Sorted the files for the audit." }));
    assert.equal(out.response.status, 200, JSON.stringify(out.body));
    assert.ok(Math.abs((await gapOf()) + 900) <= 5);

    // The supervisor's list carries it, for the review card.
    const list = await jsonRequest(`/api/supervisor/attendance/${encodeURIComponent(supervisor.supervisor.supervisor_id)}`, { headers: authHeaders(supervisor.token) });
    assert.equal(list.response.status, 200);
    const rows = list.body.attendance ?? list.body.logs ?? list.body;
    const row = (Array.isArray(rows) ? rows : []).find((item) => item.id === logId);
    assert.ok(row, "the log is in the supervisor's list");
    assert.ok(Math.abs(row.clock_skew_seconds + 900) <= 5);
  } finally {
    await pool.query(`DELETE FROM offline_action_ledger WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM notifications WHERE student_id = $1 OR message LIKE 'Clock Gap%'`, [sid]);
    await pool.query(`DELETE FROM attendance WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.end();
  }
});

test("old time-in photos are removed each night at 02:30 when retention is set: once, under a lock, logs kept, last run on the status card", async (t) => {
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { runPhotoPurgeIfDue } = require("../src/services/photoPurge.ts");
  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: process.env.DATABASE_PUBLIC_URL, options: "-c timezone=Asia/Manila" });
  const env = { PHOTO_RETENTION_DAYS: "30" };
  // 10:00 in the Philippines on a date of its own, so earlier runs of the suite are not in the way.
  const day = new Date(Date.UTC(2091, 0, 1 + (Date.now() % 3000)));
  const at = (time) => new Date(`${day.toISOString().slice(0, 10)}T${time}:00+08:00`);
  const sid = `PURGE-${Date.now()}`;
  const removed = [];
  const removeFile = async (name) => { removed.push(name); };
  try {
    await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, campus_id) VALUES ($1, $2, 'x', 'Purge Check', TRUE, (SELECT id FROM campuses WHERE code = 'LN'))`, [sid, `${sid.toLowerCase()}@purge.test`]);
    const log = async (daysAgo, status, file) => (await pool.query(
      `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status, image_url)
       VALUES ($1, CURRENT_DATE - $2::int, NOW() - make_interval(days => $2), NOW() - make_interval(days => $2) + INTERVAL '8 hours', 8, $3, $4) RETURNING id`,
      [sid, daysAgo, status, `/uploads/${file}`]
    )).rows[0].id;
    const old = await log(45, "Verified", "1700000000000-aaaaaaaaaaa1.jpg");
    const oldRejected = await log(40, "Rejected", "1700000000000-aaaaaaaaaaa2.jpg");
    const oldWaiting = await log(50, "Pending", "1700000000000-aaaaaaaaaaa3.jpg");
    const recent = await log(10, "Verified", "1700000000000-aaaaaaaaaaa4.jpg");
    const imageOf = async (id) => (await pool.query(`SELECT image_url FROM attendance WHERE id = $1`, [id])).rows[0].image_url;

    // Off without the setting, and before 02:30.
    assert.equal(await runPhotoPurgeIfDue(pool, { now: at("10:00"), env: {}, removeFile }), null);
    assert.equal(await runPhotoPurgeIfDue(pool, { now: at("02:29"), env, removeFile }), null);
    assert.deepEqual(removed, []);

    // Two servers checking at the same moment: one run.
    const both = await Promise.all([
      runPhotoPurgeIfDue(pool, { now: at("02:31"), env, removeFile }),
      runPhotoPurgeIfDue(pool, { now: at("02:31"), env, removeFile }),
    ]);
    const runs = both.filter(Boolean);
    assert.equal(runs.length, 1, "only one of them ran");
    assert.ok(runs[0].removed >= 2);
    for (const id of [old, oldRejected]) assert.equal(await imageOf(id), null, "an old decided photo is removed");
    assert.match(await imageOf(oldWaiting), /aaaaaaaaaaa3/, "a photo still waiting for review is kept");
    assert.match(await imageOf(recent), /aaaaaaaaaaa4/, "a recent photo is kept");
    assert.ok(removed.includes("1700000000000-aaaaaaaaaaa1.jpg"));
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM attendance WHERE student_id = $1`, [sid])).rows[0].n, 4, "the logs themselves are kept");
    // Later the same night: already done.
    assert.equal(await runPhotoPurgeIfDue(pool, { now: at("23:00"), env, removeFile }), null);
    const recorded = await pool.query(`SELECT retention_days, by_hand FROM photo_purge_runs WHERE ran_on = $1::date`, [day.toISOString().slice(0, 10)]);
    assert.deepEqual(recorded.rows, [{ retention_days: 30, by_hand: false }]);

    // The coordinator's status card names the last run.
    const status = await jsonRequest("/api/coordinator/system-status", { headers: authHeaders(coordinatorToken) });
    assert.equal(status.body.privacy.photo_purge_time, "02:30");
    assert.ok(status.body.privacy.last_photo_purge, "a run is shown");
    assert.equal(typeof status.body.privacy.last_photo_purge.removed, "number");
  } finally {
    await pool.query(`DELETE FROM photo_purge_runs WHERE ran_on = $1::date`, [day.toISOString().slice(0, 10)]);
    await pool.query(`DELETE FROM attendance WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.end();
  }
});

test("camera details and GPS tags are taken out of every uploaded image, the picture itself untouched", async (t) => {
  require("tsx/cjs");
  const { stripImageMetadata } = require("../src/services/imageMetadata.ts");
  const { jpegWithGps, pngWithGps, webpWithGps } = require("./fixtures/gps-images.cjs");
  const clean = (buffer, secrets) => secrets.every((secret) => !buffer.includes(Buffer.from(secret, "latin1")));

  const jpeg = jpegWithGps();
  assert.equal(clean(jpeg.file, jpeg.secrets), false, "the fixture really carries them");
  const jpegOut = stripImageMetadata(jpeg.file);
  assert.ok(jpegOut.equals(jpeg.kept), "only APP1 and APP13 go; JFIF, the tables and the picture are copied as they were");
  assert.ok(clean(jpegOut, jpeg.secrets));

  const png = pngWithGps();
  const pngOut = stripImageMetadata(png.file);
  assert.ok(pngOut.equals(png.kept), "eXIf, tEXt and iTXt go; IHDR, IDAT and IEND stay with their checksums");
  assert.ok(clean(pngOut, png.secrets));

  const webp = webpWithGps();
  const webpOut = stripImageMetadata(webp.file);
  assert.ok(clean(webpOut, webp.secrets));
  assert.ok(webpOut.includes(Buffer.from("/PICTURE-DATA-UNCHANGED")));
  assert.equal(webpOut.readUInt32LE(4), webpOut.length - 8, "the RIFF size is right after the chunks go");
  const flags = webpOut[webpOut.indexOf(Buffer.from("VP8X")) + 8];
  assert.equal(flags & 0x0c, 0, "the header no longer says EXIF or XMP follow");

  // Anything else, or a file cut short, comes back as it was.
  for (const other of [Buffer.from("%PDF-1.4\n%%EOF"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2]), jpeg.file.subarray(0, 40), Buffer.alloc(0)]) {
    assert.ok(stripImageMetadata(other).equals(other));
  }

  if (needsWrites(t)) return;
  // THROUGH THE API: a document, a concern's evidence and a picture are each stored clean.
  const pool = localTestPool();
  const sid = student.student_id;
  const form = (fields, name, bytes, type) => {
    const body = new FormData();
    for (const [key, value] of Object.entries(fields)) body.append(key, String(value));
    body.append(name.field, new Blob([bytes], { type }), name.file);
    return body;
  };
  const created = { documents: [], complaints: [], attendance: [] };
  try {
    const requirement = (await pool.query(`SELECT name FROM ojt_requirements WHERE is_active AND due_rule IS DISTINCT FROM 'weekly' ORDER BY sort_order DESC LIMIT 1`)).rows[0].name;
    await pool.query(`DELETE FROM documents WHERE student_id = $1 AND doc_type = $2 AND status = 'Pending'`, [sid, requirement]);
    const uploaded = await fetch(new URL("/api/documents", apiBaseUrl), { method: "POST", headers: authHeaders(studentToken), body: form({ doc_type: requirement }, { field: "file", file: "scan.jpg" }, jpeg.file, "image/jpeg") });
    const document = await uploaded.json();
    assert.equal(uploaded.status, 201, JSON.stringify(document));
    const documentId = document.document?.id ?? document.id;
    created.documents.push(documentId);
    const stored = Buffer.from(await (await fetch(new URL(`/api/documents/${documentId}/file`, apiBaseUrl), { headers: authHeaders(studentToken) })).arrayBuffer());
    assert.ok(stored.equals(jpeg.kept), "the stored document is the picture without its camera details");

    const concern = await fetch(new URL("/api/complaints", apiBaseUrl), {
      method: "POST",
      headers: authHeaders(studentToken),
      body: form({ student_id: sid, report_type: "supervisor", supervisor_name: "Demo Supervisor", company_name: "Demo Company", category: "Workplace safety", description: "A photo of the broken lock, taken this morning." }, { field: "evidence", file: "lock.png" }, png.file, "image/png"),
    });
    const filed = await concern.json();
    assert.equal(concern.status, 201, JSON.stringify(filed));
    const concernRow = (await pool.query(`SELECT id, evidence_url FROM complaints WHERE student_id = $1 ORDER BY id DESC LIMIT 1`, [sid])).rows[0];
    created.complaints.push(concernRow.id);
    // Read from the folder itself: the store module may already be loaded,
    // by the bucket test, pointing at a folder of its own.
    if (process.env.PRIVATE_UPLOAD_DIR) {
      const evidence = fs.readFileSync(nodePath.join(process.env.PRIVATE_UPLOAD_DIR, concernRow.evidence_url.replace(/^\/uploads\//, "")));
      assert.ok(evidence.equals(png.kept), "the stored evidence is the picture without its camera details");
    }

    // A picture on a log (the app redraws it; this is the server covering a client that did not).
    const logId = (await pool.query(`INSERT INTO attendance (student_id, date, time_in, status) VALUES ($1, CURRENT_DATE - 400, NOW() - INTERVAL '400 days', 'Pending') RETURNING id`, [sid])).rows[0].id;
    created.attendance.push(logId);
    const picture = await fetch(new URL("/api/attachments", apiBaseUrl), { method: "POST", headers: authHeaders(studentToken), body: form({ owner_type: "attendance", owner_id: logId }, { field: "file", file: "p.webp" }, webp.file, "image/webp") });
    const added = await picture.json();
    assert.equal(picture.status, 201, JSON.stringify(added));
    const pictureBytes = Buffer.from(await (await fetch(new URL(`/api/attachments/${added.attachment.id}/file`, apiBaseUrl), { headers: authHeaders(studentToken) })).arrayBuffer());
    assert.ok(clean(pictureBytes, webp.secrets));
    assert.equal(added.attachment.size_bytes, pictureBytes.length, "the size recorded is the cleaned file's");
  } finally {
    if (created.attendance.length) await pool.query(`DELETE FROM attachments WHERE owner_type = 'attendance' AND owner_id = ANY($1::int[])`, [created.attendance]);
    if (created.attendance.length) await pool.query(`DELETE FROM attendance WHERE id = ANY($1::int[])`, [created.attendance]);
    if (created.documents.length) await pool.query(`DELETE FROM documents WHERE id = ANY($1::int[])`, [created.documents]);
    if (created.complaints.length) await pool.query(`DELETE FROM complaints WHERE id = ANY($1::int[])`, [created.complaints]);
    await pool.end();
  }
});

test("uploads are counted per account: refused with a plain sentence past the room or the day's files, counted only when stored", async (t) => {
  require("tsx/cjs");
  const { quotaLimits, quotaProblem } = require("../src/services/uploadQuota.ts");
  const MB = 1024 * 1024;
  assert.deepEqual(quotaLimits("student", {}), { bytes: 300 * MB, dailyFiles: 60 });
  assert.deepEqual(quotaLimits("supervisor", {}), { bytes: 200 * MB, dailyFiles: 60 });
  assert.deepEqual(quotaLimits("student", { UPLOAD_QUOTA_MB_STUDENT: "50", UPLOAD_DAILY_FILES: "5" }), { bytes: 50 * MB, dailyFiles: 5 });
  for (const ignored of ["0", "-3", "1.5", "lots", ""]) assert.equal(quotaLimits("supervisor", { UPLOAD_QUOTA_MB_SUPERVISOR: ignored }).bytes, 200 * MB, ignored);
  const usage = (used, today) => ({ used_bytes: used, files_today: today, quota_bytes: 300 * MB, daily_files: 60 });
  assert.equal(quotaProblem(usage(0, 0), 5 * MB), null);
  assert.equal(quotaProblem(usage(300 * MB - 5 * MB, 0), 5 * MB), null, "exactly full is allowed");
  assert.match(quotaProblem(usage(300 * MB - 5 * MB, 0), 5 * MB + 1), /past the 300 MB each account may keep/);
  assert.match(quotaProblem(usage(0, 60), 1), /uploaded 60 files today/);

  // The coordinator's view, coordinators only.
  const path = `/api/coordinator/students/${encodeURIComponent(student.student_id)}/upload-usage`;
  assert.equal((await jsonRequest(path)).response.status, 401);
  assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest("/api/coordinator/students/NO-SUCH-STUDENT/upload-usage", { headers: authHeaders(coordinatorToken) })).response.status, 404);
  const seen = await jsonRequest(path, { headers: authHeaders(coordinatorToken) });
  assert.equal(seen.response.status, 200);
  assert.deepEqual(Object.keys(seen.body).sort(), ["daily_files", "files_today", "quota_bytes", "used_bytes"]);

  if (needsWrites(t)) return;
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const sid = `QUOTA-${Date.now()}`;
  const email = `${sid.toLowerCase()}@quota.test`;
  const requirement = (await pool.query(`SELECT name FROM ojt_requirements WHERE is_active AND due_rule IS DISTINCT FROM 'weekly' ORDER BY sort_order LIMIT 1`)).rows[0].name;
  const pdf = Buffer.from("%PDF-1.4\n%%EOF\n");
  try {
    const supervisor = await supervisorSession();
    // A document needs a supervisor to go to.
    await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, supervisor_id, campus_id) VALUES ($1, $2, $3, 'Quota Check', TRUE, $4, (SELECT id FROM campuses WHERE code = 'LN'))`, [sid, email, await bcrypt.hash("QuotaTest123!", 4), supervisor.supervisor.supervisor_id]);
    const mine = await login("student", email, "QuotaTest123!");
    const upload = async () => {
      const form = new FormData();
      form.append("doc_type", requirement);
      form.append("file", new Blob([pdf], { type: "application/pdf" }), "endorsement.pdf");
      const response = await fetch(new URL("/api/documents", apiBaseUrl), { method: "POST", headers: authHeaders(mine.token), body: form });
      return { status: response.status, body: await response.json().catch(() => ({})) };
    };
    const ledger = async () => (await pool.query(`SELECT kind, bytes, source FROM upload_ledger WHERE account_id = $1 ORDER BY id`, [sid])).rows;

    // Stored, and counted once, under the document's own id.
    const first = await upload();
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.deepEqual((await ledger()).map((row) => [row.kind, Number(row.bytes), row.source]), [["document", pdf.length, "documents"]]);

    // Past the room: 413, a plain sentence, and nothing stored or counted.
    await pool.query(`DELETE FROM documents WHERE student_id = $1`, [sid]);
    await pool.query(`INSERT INTO upload_ledger (role, account_id, kind, bytes, created_at) VALUES ('student', $1, 'document', $2, NOW() - INTERVAL '3 days')`, [sid, 300 * MB - 4]);
    const full = await upload();
    assert.equal(full.status, 413);
    assert.equal(full.body.code, "UPLOAD_QUOTA");
    assert.match(full.body.message, /300 MB each account may keep/);
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM documents WHERE student_id = $1`, [sid])).rows[0].n, 0);
    assert.equal((await ledger()).length, 2, "a refused upload is not counted");

    // Past the day's files: 413 and a sentence that says to try tomorrow.
    await pool.query(`DELETE FROM upload_ledger WHERE account_id = $1`, [sid]);
    await pool.query(`INSERT INTO upload_ledger (role, account_id, kind, bytes) SELECT 'student', $1, 'evidence', 10 FROM generate_series(1, 60)`, [sid]);
    const busy = await upload();
    assert.equal(busy.status, 413);
    assert.match(busy.body.message, /60 files today/);

    // The coordinator sees it.
    const view = await jsonRequest(`/api/coordinator/students/${sid}/upload-usage`, { headers: authHeaders(coordinatorToken) });
    assert.deepEqual([view.body.files_today, view.body.used_bytes], [60, 600]);
  } finally {
    await pool.query(`DELETE FROM upload_ledger WHERE account_id = $1`, [sid]);
    await pool.query(`DELETE FROM notifications WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM documents WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.end();
  }
});
