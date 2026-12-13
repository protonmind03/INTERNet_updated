/*
| API tests: Iterations 12 to 20 (offline limits, pictures, backups, the day's rules, the Time Record).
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
const { dayRulesFixture, jsonBody, localTestPool, needsWrites, rejectionFixture, shiftDay, supervisorSession, signedIn } = require("./apiShared.cjs");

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
| ITERATION 12: OFFLINE LIMITS AND DECIDED-FIRST VERSIONS
|--------------------------------------------------------------------------
*/

test("offline age limits: one per kind of step, the old variable as the fallback, then 12/12/24", () => {
  require("tsx/cjs");
  const { offlineMaxAgeHoursFor, offlineLimits, readOfflineStamp } = require("../src/services/offlineActions.ts");
  assert.deepEqual(offlineLimits({}), { "time-in": 12, lunch: 12, "time-out": 24 });
  // The old variable fills in for any that is not set.
  assert.deepEqual(offlineLimits({ OFFLINE_ACTION_MAX_AGE_HOURS: "6" }), { "time-in": 6, lunch: 6, "time-out": 6 });
  // Each of its own wins; out of range or not a number is ignored.
  const env = { OFFLINE_ACTION_MAX_AGE_HOURS: "6", OFFLINE_MAX_AGE_HOURS_TIME_OUT: "48", OFFLINE_MAX_AGE_HOURS_LUNCH: "0", OFFLINE_MAX_AGE_HOURS_TIME_IN: "abc" };
  assert.deepEqual(offlineLimits(env), { "time-in": 6, lunch: 6, "time-out": 48 });
  assert.equal(offlineMaxAgeHoursFor("time-out", { OFFLINE_MAX_AGE_HOURS_TIME_OUT: "73" }), 24);
  assert.equal(offlineMaxAgeHoursFor("lunch", { OFFLINE_MAX_AGE_HOURS_LUNCH: "72" }), 72);
  // The stamp reads the limit for its kind.
  const now = new Date("2026-10-18T12:00:00Z");
  const body = (hoursAgo) => ({ occurred_at: new Date(now.getTime() - hoursAgo * 3_600_000).toISOString(), client_request_id: "abcdefgh-1234" });
  assert.equal(readOfflineStamp(body(20), "time-out", null, now, offlineMaxAgeHoursFor("time-out", {})).kind, "offline");
  assert.equal(readOfflineStamp(body(20), "break", null, now, offlineMaxAgeHoursFor("lunch", {})).kind, "invalid");
});

test("GET /api/offline/limits: the student's phone reads the three limits", async () => {
  assert.equal((await jsonRequest("/api/offline/limits")).response.status, 401);
  assert.equal((await jsonRequest("/api/offline/limits", { headers: authHeaders(coordinatorToken) })).response.status, 403);
  const { response, body } = await jsonRequest("/api/offline/limits", { headers: authHeaders(studentToken) });
  assert.equal(response.status, 200);
  for (const key of ["time_in", "lunch", "time_out"]) {
    assert.ok(Number.isFinite(body.hours[key]) && body.hours[key] >= 1 && body.hours[key] <= 72, key);
  }
});

test("expected_version: whole positive numbers only; nothing sent means decided as before", () => {
  require("tsx/cjs");
  const { expectedVersion } = require("../src/services/versions.ts");
  assert.equal(expectedVersion({}), undefined);
  assert.equal(expectedVersion(null), undefined);
  assert.equal(expectedVersion({ expected_version: "" }), undefined);
  assert.equal(expectedVersion({ expected_version: 0 }), undefined);
  assert.equal(expectedVersion({ expected_version: 1.5 }), undefined);
  assert.equal(expectedVersion({ expected_version: "3" }), 3);
  assert.equal(expectedVersion({ expected_version: 7 }), 7);
});

test("versions: a real change moves it, an update that changes nothing does not; the lists return it", async (t) => {
  if (needsWrites(t)) return;
  const f = await rejectionFixture("VER");
  try {
    const id = await f.log({ daysAgo: 1, open: false });
    const version = async () => Number((await f.row(id)).version);
    assert.equal(await version(), 1);
    await f.pool.query(`UPDATE attendance SET note = note WHERE id = $1`, [id]);
    assert.equal(await version(), 1, "nothing changed");
    await f.pool.query(`UPDATE attendance SET note = 'changed' WHERE id = $1`, [id]);
    assert.equal(await version(), 2);
    // The lists reviewers decide from carry it.
    const filed = await jsonRequest("/api/absences", jsonBody(f.mine.token, "POST", { date: shiftDay(f.phToday(), 3), reason: "A planned errand." }));
    assert.equal(filed.response.status, 201, JSON.stringify(filed.body));
    const absences = await jsonRequest("/api/absences/supervisor", { headers: authHeaders(f.supervisor.token) });
    assert.equal(Number(absences.body.absences.find((row) => row.id === filed.body.absence.id).version), 1);
    const doc = (await f.pool.query(
      `INSERT INTO documents (student_id, doc_type, original_filename, file_path, mime_type, size_bytes, status)
       VALUES ($1, 'Version check file', 'file.pdf', '/uploads/version-check.pdf', 'application/pdf', 10, 'Pending') RETURNING id`,
      [f.sid]
    )).rows[0].id;
    try {
      const documents = await jsonRequest("/api/documents/supervisor", { headers: authHeaders(f.supervisor.token) });
      assert.equal(Number(documents.body.documents.find((row) => row.id === doc).version), 1);
      // The coordinator's record of the student too: its document and absence decisions send it back.
      const record = await jsonRequest(`/api/coordinator/students/${encodeURIComponent(f.sid)}/overview`, { headers: authHeaders(coordinatorToken) });
      assert.equal(record.response.status, 200);
      assert.equal(Number(record.body.documents.find((row) => row.id === doc).version), 1);
      assert.equal(Number(record.body.absences.find((row) => row.id === filed.body.absence.id).version), 1);
    } finally {
      await f.pool.query(`DELETE FROM documents WHERE id = $1`, [doc]);
    }
  } finally {
    await f.cleanup();
  }
});

test("every review decision sent with an old version gets 409 and the record as it is now; with the current one it goes ahead", async (t) => {
  if (needsWrites(t)) return;
  const f = await rejectionFixture("STALE");
  const pool = f.pool;
  const made = { tasks: [], documents: [], journals: [] };
  try {
    const stale = async (path, method, token, body, label) => {
      const answer = await jsonRequest(path, jsonBody(token, method, { ...body, expected_version: 1 }));
      assert.equal(answer.response.status, 409, `${label}: ${JSON.stringify(answer.body)}`);
      assert.equal(answer.body.code, "STALE", label);
      assert.equal(answer.body.current.version, 2, label);
      assert.match(answer.body.message, /changed while you had it open/, label);
      return answer;
    };

    // Attendance: a decision, and only the photo rejected.
    const closed = await f.log({ daysAgo: 1, open: false });
    await pool.query(`UPDATE attendance SET note = 'edited by the student' WHERE id = $1`, [closed]);
    await stale(`/api/attendance/${closed}/status`, "PATCH", f.supervisor.token, { status: "Verified", expected_status: "Pending" }, "attendance");
    assert.equal((await f.row(closed)).status, "Pending", "nothing written");
    const fine = await jsonRequest(`/api/attendance/${closed}/status`, jsonBody(f.supervisor.token, "PATCH", { status: "Verified", expected_status: "Pending", expected_version: 2 }));
    assert.equal(fine.response.status, 200, JSON.stringify(fine.body));
    const open = await f.log();
    await pool.query(`UPDATE attendance SET note = 'edited' WHERE id = $1`, [open]);
    await stale(`/api/attendance/${open}/reject-time-in`, "POST", f.supervisor.token, { reason: "The face is out of the frame." }, "photo");
    assert.equal((await f.row(open)).photo_redo_status, null, "the photo was not rejected");

    // A task.
    const task = (await pool.query(`INSERT INTO tasks (student_id, title, status, due_date) VALUES ($1, 'Stale check', 'Submitted', CURRENT_DATE + 3) RETURNING id`, [f.sid])).rows[0].id;
    made.tasks.push(task);
    await pool.query(`UPDATE tasks SET submission_notes = 'resubmitted' WHERE id = $1`, [task]);
    await stale(`/api/tasks/${task}/review`, "PATCH", f.supervisor.token, { status: "Reviewed", review_notes: "Good." }, "task");
    const taskFine = await jsonRequest(`/api/tasks/${task}/review`, jsonBody(f.supervisor.token, "PATCH", { status: "Reviewed", review_notes: "Good.", expected_version: 2 }));
    assert.equal(taskFine.response.status, 200, JSON.stringify(taskFine.body));

    // A document: the supervisor and the coordinator are both checked.
    const doc = (await pool.query(
      `INSERT INTO documents (student_id, doc_type, original_filename, file_path, mime_type, size_bytes, status)
       VALUES ($1, 'Stale check file', 'file.pdf', '/uploads/stale-check.pdf', 'application/pdf', 10, 'Pending') RETURNING id`,
      [f.sid]
    )).rows[0].id;
    made.documents.push(doc);
    await pool.query(`UPDATE documents SET original_filename = 'file-2.pdf' WHERE id = $1`, [doc]);
    await stale(`/api/documents/${doc}/review`, "PATCH", f.supervisor.token, { status: "Approved", review_notes: "" }, "document");
    await stale(`/api/documents/${doc}/review`, "PATCH", coordinatorToken, { status: "Approved", review_notes: "" }, "document, coordinator");
    assert.equal((await pool.query(`SELECT status FROM documents WHERE id = $1`, [doc])).rows[0].status, "Pending");
    const docFine = await jsonRequest(`/api/documents/${doc}/review`, jsonBody(f.supervisor.token, "PATCH", { status: "Approved", review_notes: "", expected_version: 2 }));
    assert.equal(docFine.response.status, 200, JSON.stringify(docFine.body));

    // An absence.
    const filed = await jsonRequest("/api/absences", jsonBody(f.mine.token, "POST", { date: shiftDay(f.phToday(), 4), reason: "A planned errand." }));
    assert.equal(filed.response.status, 201, JSON.stringify(filed.body));
    const absence = filed.body.absence.id;
    await pool.query(`UPDATE absences SET reason = 'A planned errand, changed.' WHERE id = $1`, [absence]);
    await stale(`/api/absences/${absence}/review`, "PATCH", f.supervisor.token, { status: "Excused", notes: "" }, "absence");
    const absenceFine = await jsonRequest(`/api/absences/${absence}/review`, jsonBody(f.supervisor.token, "PATCH", { status: "Excused", notes: "", expected_version: 2 }));
    assert.equal(absenceFine.response.status, 200, JSON.stringify(absenceFine.body));

    // A weekly report.
    const journal = (await pool.query(`INSERT INTO journals (student_id, week_start, activities, learnings) VALUES ($1, DATE_TRUNC('week', CURRENT_DATE)::date - 14, 'Did things.', 'Learned things.') RETURNING id`, [f.sid])).rows[0].id;
    made.journals.push(journal);
    await pool.query(`UPDATE journals SET activities = 'Did more things.' WHERE id = $1`, [journal]);
    await stale(`/api/journals/${journal}/review`, "PATCH", f.supervisor.token, { status: "Reviewed", notes: "" }, "journal");
    const journalFine = await jsonRequest(`/api/journals/${journal}/review`, jsonBody(f.supervisor.token, "PATCH", { status: "Reviewed", notes: "", expected_version: 2 }));
    assert.equal(journalFine.response.status, 200, JSON.stringify(journalFine.body));

    // An appeal, decided by the coordinator.
    const appealed = await f.log({ daysAgo: 2, open: false });
    const appeal = (await pool.query(
      `INSERT INTO attendance_appeals (attendance_id, student_id, kind, reason) VALUES ($1, $2, 'attendance_rejection', 'It was right.') RETURNING id`,
      [appealed, f.sid]
    )).rows[0].id;
    await pool.query(`UPDATE attendance_appeals SET reason = 'It was right, really.' WHERE id = $1`, [appeal]);
    await stale(`/api/coordinator/appeals/${appeal}`, "PUT", coordinatorToken, { decision: "upheld", note: "The decision stands." }, "appeal");
    assert.equal((await pool.query(`SELECT status FROM attendance_appeals WHERE id = $1`, [appeal])).rows[0].status, "open");
    const appeals = await jsonRequest("/api/coordinator/appeals?status=open", { headers: authHeaders(coordinatorToken) });
    assert.equal(Number(appeals.body.appeals.find((row) => row.id === appeal).version), 2);

    // No version sent: decided as before (an older copy of the app).
    const older = await f.log({ daysAgo: 3, open: false });
    await pool.query(`UPDATE attendance SET note = 'edited' WHERE id = $1`, [older]);
    const asBefore = await jsonRequest(`/api/attendance/${older}/status`, jsonBody(f.supervisor.token, "PATCH", { status: "Verified", expected_status: "Pending" }));
    assert.equal(asBefore.response.status, 200, JSON.stringify(asBefore.body));
  } finally {
    await pool.query(`DELETE FROM attendance_appeals WHERE student_id = $1`, [f.sid]);
    if (made.tasks.length) await pool.query(`DELETE FROM tasks WHERE id = ANY($1::int[])`, [made.tasks]);
    if (made.documents.length) await pool.query(`DELETE FROM documents WHERE id = ANY($1::int[])`, [made.documents]);
    if (made.journals.length) await pool.query(`DELETE FROM journals WHERE id = ANY($1::int[])`, [made.journals]);
    await f.cleanup();
  }
});

test("a stale version on another supervisor's record says nothing about it: the route refuses it as before", async (t) => {
  if (needsWrites(t)) return;
  const f = await rejectionFixture("LEAK");
  const pool = f.pool;
  const other = `${f.sid}-X`;
  try {
    // An intern who is not this supervisor's.
    await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, supervisor_id, campus_id) VALUES ($1, $2, 'x', 'Not yours', TRUE, NULL, (SELECT id FROM campuses WHERE code = 'LN'))`, [other, `${other.toLowerCase()}@rejection.test`]);
    const log = (await pool.query(
      `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status) VALUES ($1, CURRENT_DATE - 1, NOW() - INTERVAL '5 hours', NOW() - INTERVAL '1 hour', 4, 'Pending') RETURNING id`,
      [other]
    )).rows[0].id;
    await pool.query(`UPDATE attendance SET note = 'edited' WHERE id = $1`, [log]);
    const answer = await jsonRequest(`/api/attendance/${log}/status`, jsonBody(f.supervisor.token, "PATCH", { status: "Verified", expected_status: "Pending", expected_version: 1 }));
    assert.notEqual(answer.response.status, 409, JSON.stringify(answer.body));
    assert.notEqual(answer.body.code, "STALE");
    assert.equal(answer.body.current, undefined);
    assert.equal((await pool.query(`SELECT status FROM attendance WHERE id = $1`, [log])).rows[0].status, "Pending");
  } finally {
    await pool.query(`DELETE FROM attendance WHERE student_id = $1`, [other]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [other]);
    await f.cleanup();
  }
});

/*
|--------------------------------------------------------------------------
| ITERATION 13: PICTURES (PREVIEWS, SENT LATER, THE ZIP)
|--------------------------------------------------------------------------
*/

test("pictures sent later: held to the time-out's age limit; names in the ZIP's Pictures folder", () => {
  require("tsx/cjs");
  const { lateProblem } = require("../src/routes/attachments.ts");
  const { pictureZipNames } = require("../src/services/documentZip.ts");
  const now = new Date("2026-10-18T12:00:00Z");
  const ago = (hours) => new Date(now.getTime() - hours * 3_600_000).toISOString();
  // Sent at once (no time given), or not a time-out's: no limit here.
  assert.equal(lateProblem("attendance", undefined, now, 24), null);
  assert.equal(lateProblem("journal", ago(100), now, 24), null);
  assert.equal(lateProblem("attendance", ago(23), now, 24), null);
  assert.match(lateProblem("attendance", ago(25), now, 24), /more than 24 hours ago/);
  assert.match(lateProblem("attendance", "yesterday", now, 24), /not right/);
  assert.match(lateProblem("attendance", new Date(now.getTime() + 10 * 60_000).toISOString(), now, 24), /not right/);

  assert.deepEqual(
    pictureZipNames([
      { student_name: "Ana Cruz", owner_type: "attendance", entry_date: "2026-10-14", mime_type: "image/jpeg" },
      { student_name: "Ana Cruz", owner_type: "attendance", entry_date: "2026-10-14", mime_type: "image/webp" },
      { student_name: "Ana Cruz", owner_type: "journal", entry_date: "2026-10-12", mime_type: "image/png" },
      { student_name: "Ben/Dela:Cruz", owner_type: "attendance", entry_date: null, mime_type: "image/jpeg" },
    ]),
    [
      "Pictures/Ana Cruz/Time-out 2026-10-14 - 1.jpg",
      "Pictures/Ana Cruz/Time-out 2026-10-14 - 2.webp",
      "Pictures/Ana Cruz/Weekly report 2026-10-12 - 1.png",
      "Pictures/Ben Dela Cruz/Time-out undated - 1.jpg",
    ]
  );
});

test("a picture's preview: a small WebP kept beside it, listed, and sent only to whoever may see the picture", async (t) => {
  assert.equal((await jsonRequest("/api/attachments/1/preview")).response.status, 401);
  assert.equal((await jsonRequest("/api/attachments/999999999/preview", { headers: authHeaders(coordinatorToken) })).response.status, 404);
  if (needsWrites(t)) return;
  const f = await rejectionFixture("PREV");
  const pool = f.pool;
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("a small jpeg body")]);
  const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.from([1, 0, 0, 0]), Buffer.from("WEBPVP8 preview")]);
  const send = async (token, fields, picture, preview) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
    if (picture) form.append("file", new Blob([picture], { type: "image/jpeg" }), "photo.jpg");
    if (preview) form.append("preview", new Blob([preview], { type: "image/webp" }), "preview.webp");
    const response = await fetch(new URL("/api/attachments", apiBaseUrl), { method: "POST", headers: authHeaders(token), body: form });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };
  try {
    const logId = await f.log({ daysAgo: 1, open: false });
    const log = { owner_type: "attendance", owner_id: logId };
    // A preview must be a WebP, and small.
    assert.equal((await send(f.mine.token, log, jpeg, jpeg)).status, 400);
    assert.equal((await send(f.mine.token, log, jpeg, Buffer.concat([webp, Buffer.alloc(200 * 1024)]))).status, 400);

    const added = await send(f.mine.token, { ...log, client_ref: "ref-preview-0001" }, jpeg, webp);
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.equal(added.body.attachment.has_preview, true);
    const plain = await send(f.mine.token, log, jpeg);
    assert.equal(plain.body.attachment.has_preview, false, "a picture with no preview, as before");
    const kept = (await pool.query(`SELECT preview_path, preview_size_bytes FROM attachments WHERE id = $1`, [added.body.attachment.id])).rows[0];
    assert.match(kept.preview_path, /^\/uploads\/\d+-[a-f0-9]{12}\.webp$/);
    assert.equal(kept.preview_size_bytes, webp.length);
    // The quota counts both.
    const ledger = (await pool.query(`SELECT bytes FROM upload_ledger WHERE source = 'attachments' AND source_id = $1`, [added.body.attachment.id])).rows[0];
    assert.equal(Number(ledger.bytes), jpeg.length + webp.length);

    // Listed with has_preview; the preview itself to the student, their supervisor and a coordinator only.
    const listed = (await jsonRequest(`/api/attachments?owner_type=attendance&owner_id=${logId}`, { headers: authHeaders(f.supervisor.token) })).body;
    assert.deepEqual(listed.attachments.map((item) => item.has_preview), [true, false]);
    for (const token of [f.mine.token, f.supervisor.token, coordinatorToken]) {
      const response = await fetch(new URL(`/api/attachments/${added.body.attachment.id}/preview`, apiBaseUrl), { headers: authHeaders(token) });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "image/webp");
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), webp);
    }
    assert.equal((await jsonRequest(`/api/attachments/${added.body.attachment.id}/preview`, { headers: authHeaders(studentToken) })).response.status, 404);
    assert.equal((await jsonRequest(`/api/attachments/${plain.body.attachment.id}/preview`, { headers: authHeaders(f.mine.token) })).response.status, 404, "none was sent");
  } finally {
    await pool.query(`DELETE FROM upload_ledger WHERE account_id = $1`, [f.sid]);
    await pool.query(`DELETE FROM attachments WHERE student_id = $1`, [f.sid]);
    await f.cleanup();
  }
});

test("pictures sent later from the phone: one sent twice is kept once, and they are held to the time-out's age", async (t) => {
  if (needsWrites(t)) return;
  const f = await rejectionFixture("LATE");
  const pool = f.pool;
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("a small jpeg body")]);
  const send = async (fields) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
    form.append("file", new Blob([jpeg], { type: "image/jpeg" }), "photo.jpg");
    const response = await fetch(new URL("/api/attachments", apiBaseUrl), { method: "POST", headers: authHeaders(f.mine.token), body: form });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };
  try {
    const logId = await f.log({ daysAgo: 0, open: false });
    const log = { owner_type: "attendance", owner_id: logId };
    const hoursAgo = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();
    assert.equal((await send({ ...log, client_ref: "bad ref!" })).status, 400);

    const first = await send({ ...log, client_ref: "phone-ref-0001", occurred_at: hoursAgo(1) });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    // The answer was lost and the phone sends it again: the same picture, not a second one.
    const again = await send({ ...log, client_ref: "phone-ref-0001", occurred_at: hoursAgo(1) });
    assert.equal(again.status, 200);
    assert.equal(again.body.attachment.id, first.body.attachment.id);
    // Two at once with the same id: still one.
    const [a, b] = await Promise.all([
      send({ ...log, client_ref: "phone-ref-0002", occurred_at: hoursAgo(1) }),
      send({ ...log, client_ref: "phone-ref-0002", occurred_at: hoursAgo(1) }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [200, 201]);
    assert.equal(a.body.attachment.id, b.body.attachment.id);
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM attachments WHERE owner_type = 'attendance' AND owner_id = $1`, [logId])).rows[0].n, 2);

    // Older than the time-out's own limit (24 hours by default): refused like it.
    const old = await send({ ...log, client_ref: "phone-ref-0003", occurred_at: hoursAgo(30) });
    assert.equal(old.status, 409);
    assert.equal(old.body.code, "TOO_OLD");
    assert.match(old.body.message, /more than \d+ hours ago/);
    // A picture already there is still answered after the log is decided (the answer was lost after it went in).
    await pool.query(`UPDATE attendance SET status = 'Verified' WHERE id = $1`, [logId]);
    assert.equal((await send({ ...log, client_ref: "phone-ref-0001" })).status, 200);
    assert.equal((await send({ ...log, client_ref: "phone-ref-0004" })).status, 409, "a new one is refused on a decided log");
  } finally {
    await pool.query(`DELETE FROM upload_ledger WHERE account_id = $1`, [f.sid]);
    await pool.query(`DELETE FROM attachments WHERE student_id = $1`, [f.sid]);
    await f.cleanup();
  }
});

test("the coordinator's ZIP with Include pictures: time-out and weekly report pictures by student, never a concern's, inside the limits", async (t) => {
  if (needsWrites(t)) return;
  const { unzipSync } = require("fflate");
  const f = await rejectionFixture("ZIPP");
  const pool = f.pool;
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`zip picture ${f.sid}`)]);
  const send = async (fields) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
    form.append("file", new Blob([jpeg], { type: "image/jpeg" }), "photo.jpg");
    const response = await fetch(new URL("/api/attachments", apiBaseUrl), { method: "POST", headers: authHeaders(f.mine.token), body: form });
    assert.equal(response.status, 201);
  };
  let journalId = null;
  let concernId = null;
  try {
    const logId = await f.log({ daysAgo: 1, open: false });
    const day = (await pool.query(`SELECT TO_CHAR(date, 'YYYY-MM-DD') AS d FROM attendance WHERE id = $1`, [logId])).rows[0].d;
    journalId = (await pool.query(`INSERT INTO journals (student_id, week_start, activities, learnings) VALUES ($1, DATE_TRUNC('week', CURRENT_DATE)::date - 7, 'Did.', 'Learned.') RETURNING id, TO_CHAR(week_start, 'YYYY-MM-DD') AS w`, [f.sid])).rows[0];
    concernId = (await pool.query(`INSERT INTO complaints (student_id, report_type, category, description) VALUES ($1, 'supervisor', 'Conduct', 'A concern for the ZIP test.') RETURNING id`, [f.sid])).rows[0].id;
    await send({ owner_type: "attendance", owner_id: logId });
    await send({ owner_type: "attendance", owner_id: logId });
    await send({ owner_type: "journal", owner_id: journalId.id });
    await send({ owner_type: "complaint", owner_id: concernId });

    const supervisorId = encodeURIComponent(f.supervisor.supervisor.supervisor_id);
    // No document of this requirement: without pictures there is nothing to send.
    const query = `?supervisor=${supervisorId}&doc_type=No%20such%20requirement`;
    const none = await jsonRequest(`/api/coordinator/documents/zip${query}`, { headers: authHeaders(coordinatorToken) });
    assert.equal(none.response.status, 404);
    const response = await fetch(new URL(`/api/coordinator/documents/zip${query}&include_pictures=1`, apiBaseUrl), { headers: authHeaders(coordinatorToken) });
    assert.equal(response.status, 200);
    const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
    const mine = Object.keys(files).filter((name) => name.startsWith(`Pictures/Check ZIPP/`)).sort();
    assert.deepEqual(mine, [
      `Pictures/Check ZIPP/Time-out ${day} - 1.jpg`,
      `Pictures/Check ZIPP/Time-out ${day} - 2.jpg`,
      `Pictures/Check ZIPP/Weekly report ${journalId.w} - 1.jpg`,
    ]);
    assert.deepEqual(Buffer.from(files[mine[0]]), jpeg, "the picture itself, byte for byte");
    // Logged as part of the download.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const audit = await auditOnceWritten("action=document.bulk_download&limit=5", authHeaders(coordinatorToken), (entries) => entries.some((entry) => String(entry.details?.filters || "").includes("include_pictures")));
    const logged = audit.body.entries.find((entry) => String(entry.details?.filters || "").includes("include_pictures"));
    assert.ok(logged && logged.details.pictures >= 3, JSON.stringify(audit.body.entries.slice(0, 2)));
  } finally {
    await pool.query(`DELETE FROM upload_ledger WHERE account_id = $1`, [f.sid]);
    await pool.query(`DELETE FROM attachments WHERE student_id = $1`, [f.sid]);
    if (journalId) await pool.query(`DELETE FROM journals WHERE id = $1`, [journalId.id]);
    if (concernId) await pool.query(`DELETE FROM complaints WHERE id = $1`, [concernId]);
    await f.cleanup();
  }
});

/*
|--------------------------------------------------------------------------
| ITERATION 14: THE LOADING PROTOTYPES STAY IN THE BRAND PREVIEW
|--------------------------------------------------------------------------
*/

test("the loading prototypes P1 to P3 are reached only from the brand preview, never from sign-in", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const src = path.join(__dirname, "..", "..", "my-pwa", "src");
  const importers = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(tsx?|jsx?)$/.test(entry.name) && /LoadingPrototypes|loadingPrototypeData/.test(fs.readFileSync(full, "utf8"))) {
        importers.push(path.relative(src, full).split(path.sep).join("/"));
      }
    }
  };
  walk(src);
  assert.deepEqual(importers.sort(), ["brand/BrandPreview.tsx", "brand/LoadingPrototypes.tsx", "brand/loadingPrototypeData.ts"].sort());
  // The preview itself is in a build only in development or with VITE_BRAND_PREVIEW=true.
  const app = fs.readFileSync(path.join(src, "App.tsx"), "utf8");
  assert.match(app, /import\.meta\.env\.DEV \|\| import\.meta\.env\.VITE_BRAND_PREVIEW === "true" \? lazy\(\(\) => import\("\.\/brand\/BrandPreview"\)\) : null/);
  // Nothing on the sign-in path names them.
  for (const file of ["pages/Door.tsx", "brand/SplashScreen.tsx"]) {
    assert.doesNotMatch(fs.readFileSync(path.join(src, file), "utf8"), /BrandPreview|LoadingPrototypes|PrototypeRun/, file);
  }
});

/*
|--------------------------------------------------------------------------
| ITERATION 15: SCHEDULED BACKUPS
|--------------------------------------------------------------------------
*/

/** A stand-in bucket that speaks the parts of S3 the backups use: multipart upload, copy, abort, read. */
async function multipartStandIn() {
  const http = require("node:http");
  const objects = new Map();
  const uploads = new Map();
  const log = [];
  let next = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      const key = decodeURIComponent(url.pathname);
      const q = url.searchParams;
      const body = Buffer.concat(chunks);
      const xml = (status, text) => res.writeHead(status, { "Content-Type": "application/xml" }).end(`<?xml version="1.0" encoding="UTF-8"?>${text}`);
      if (req.method === "POST" && q.has("uploads")) {
        const id = `u${(next += 1)}`;
        uploads.set(id, { key, parts: new Map() });
        log.push(["create", key]);
        return xml(200, `<InitiateMultipartUploadResult><Bucket>b</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      }
      if (req.method === "PUT" && q.has("uploadId")) {
        uploads.get(q.get("uploadId")).parts.set(Number(q.get("partNumber")), body);
        log.push(["part", Number(q.get("partNumber")), body.length]);
        return res.writeHead(200, { ETag: `"p${q.get("partNumber")}"` }).end();
      }
      if (req.method === "POST" && q.has("uploadId")) {
        const upload = uploads.get(q.get("uploadId"));
        const parts = [...upload.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, part]) => part);
        objects.set(key, Buffer.concat(parts));
        uploads.delete(q.get("uploadId"));
        log.push(["complete", key]);
        return xml(200, `<CompleteMultipartUploadResult><Bucket>b</Bucket><Key>${key}</Key><ETag>"x"</ETag></CompleteMultipartUploadResult>`);
      }
      if (req.method === "DELETE" && q.has("uploadId")) {
        uploads.delete(q.get("uploadId"));
        log.push(["abort", key]);
        return res.writeHead(204).end();
      }
      if (req.method === "PUT" && req.headers["x-amz-copy-source"]) {
        const from = decodeURIComponent(String(req.headers["x-amz-copy-source"]).replace(/^\/?/, "/"));
        objects.set(key, objects.get(from));
        log.push(["copy", from, key]);
        return xml(200, `<CopyObjectResult><ETag>"x"</ETag><LastModified>2026-10-18T00:00:00.000Z</LastModified></CopyObjectResult>`);
      }
      if (req.method === "GET" && objects.has(key)) return res.writeHead(200).end(objects.get(key));
      return xml(404, `<Error><Code>NoSuchKey</Code></Error>`);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { endpoint: `http://127.0.0.1:${server.address().port}`, objects, uploads, log, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("backup settings: all or none, a public age key only, the prefix tidied; keys by Philippine date; failures told without secrets", () => {
  require("tsx/cjs");
  const { backupSettings, backupKeys, safeDetail } = require("../src/services/backups.ts");
  assert.equal(backupSettings({}), null);
  const base = { BACKUP_R2_ACCOUNT_ID: "acct", BACKUP_R2_ACCESS_KEY_ID: "id", BACKUP_R2_SECRET_ACCESS_KEY: "s", BACKUP_R2_BUCKET: "b" };
  assert.match(backupSettings(base).problem, /Missing: BACKUP_AGE_RECIPIENT/);
  assert.match(backupSettings({ ...base, BACKUP_AGE_RECIPIENT: "AGE-SECRET-KEY-1QQQ" }).problem, /not an age public key/);
  const ok = backupSettings({ ...base, BACKUP_AGE_RECIPIENT: "age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq", BACKUP_R2_PREFIX: "/nightly" });
  assert.deepEqual(ok.settings.prefix, "nightly/");
  assert.equal(ok.settings.bucket.endpoint, "https://acct.r2.cloudflarestorage.com");
  assert.equal(backupSettings({ ...base, BACKUP_AGE_RECIPIENT: "age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq" }).settings.prefix, "backups/");
  assert.match(backupSettings({ ...base, BACKUP_AGE_RECIPIENT: "age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq", BACKUP_R2_PREFIX: "a b" }).problem, /BACKUP_R2_PREFIX/);

  // 01:30 Philippine time on the 1st is still the previous evening in UTC: the keys follow the Philippine date.
  const first = backupKeys("backups/", new Date("2026-10-31T17:30:00Z"));
  assert.deepEqual(first, {
    daily: "backups/database/daily/2026-11-01.dump.age",
    monthly: "backups/database/monthly/2026-11.dump.age",
    uploads: "backups/uploads/weekly/2026-11-01.zip.age",
  });
  assert.equal(backupKeys("backups/", new Date("2026-11-01T17:30:00Z")).monthly, null);

  const said = safeDetail(new Error("connect to postgresql://postgres:hunter2@postgres.railway.internal:5432/railway failed; password=hunter2 AGE-SECRET-KEY-1ABCDEF at https://acct.r2.cloudflarestorage.com/b"));
  assert.doesNotMatch(said, /hunter2|ABCDEF|cloudflarestorage|railway\.internal/);
  assert.match(said, /^connect to postgresql:\/\/… failed/);
});

test("a backup streams through age encryption into equal parts; a dump that fails is abandoned, never left as a backup", async () => {
  require("tsx/cjs");
  const { Readable } = require("node:stream");
  const { encryptStream, decryptStream, uploadStream, copyObject, backupClient, PART_SIZE } = require("../src/services/backups.ts");
  const { generateIdentity, identityToRecipient } = await import("age-encryption");
  const identity = await generateIdentity();
  const recipient = await identityToRecipient(identity);
  const store = await multipartStandIn();
  try {
    const client = backupClient({ bucket: { endpoint: store.endpoint, accessKeyId: "k", secretAccessKey: "s", bucket: "backups" }, prefix: "", recipient });
    // A little over two parts, in uneven pieces.
    const plain = Buffer.alloc(2 * PART_SIZE + 12345);
    for (let i = 0; i < plain.length; i += 4096) plain[i] = i % 251;
    const pieces = [];
    for (let at = 0; at < plain.length; at += 3_000_001) pieces.push(plain.subarray(at, at + 3_000_001));
    const sealed = await encryptStream(Readable.from(pieces), recipient);
    const sent = await uploadStream(client, "backups", "database/daily/2026-10-18.dump.age", sealed);
    const kept = store.objects.get("/backups/database/daily/2026-10-18.dump.age");
    assert.ok(kept, "the object is in the bucket");
    assert.equal(sent.bytes, kept.length);
    assert.equal(sent.sha256, require("node:crypto").createHash("sha256").update(kept).digest("hex"));
    // Every part but the last is the same size, as R2 asks.
    const parts = store.log.filter((entry) => entry[0] === "part").map((entry) => entry[2]);
    assert.equal(parts.length, 3);
    assert.deepEqual(parts.slice(0, -1), [PART_SIZE, PART_SIZE]);
    // Encrypted: the bytes are not the dump's, and only the private key opens them.
    assert.equal(kept.subarray(0, 21).toString(), "age-encryption.org/v1");
    assert.equal(kept.includes(plain.subarray(4096, 4096 + 64)), false);
    const opened = [];
    for await (const chunk of await decryptStream(Readable.from([kept]), identity)) opened.push(Buffer.from(chunk));
    assert.ok(Buffer.concat(opened).equals(plain), "decrypted, it is the dump byte for byte");
    const other = await generateIdentity();
    await assert.rejects(async () => {
      for await (const _ of await decryptStream(Readable.from([kept]), other)) void _;
    });

    // The 1st of the month: a copy under monthly/.
    await copyObject(client, "backups", "database/daily/2026-10-18.dump.age", "database/monthly/2026-10.dump.age");
    assert.ok(store.objects.get("/backups/database/monthly/2026-10.dump.age").equals(kept));

    // pg_dump stopped with an error: the upload is abandoned and nothing is left behind.
    await assert.rejects(
      uploadStream(client, "backups", "database/daily/broken.dump.age", Readable.from([Buffer.from("half a dump")]), async () => {
        throw new Error("pg_dump stopped with code 1");
      }),
      /pg_dump stopped/
    );
    assert.equal(store.objects.has("/backups/database/daily/broken.dump.age"), false);
    assert.deepEqual(store.log.at(-1), ["abort", "/backups/database/daily/broken.dump.age"]);
    assert.equal(store.uploads.size, 0);
  } finally {
    await store.close();
  }
});

test("backup runs on the status card: the last good one, a failure, a missed night, a run that never finished, and the monthly restore drill", async (t) => {
  assert.equal((await jsonRequest("/api/coordinator/backups/restore-drill", { method: "POST" })).response.status, 401);
  assert.equal((await jsonRequest("/api/coordinator/backups/restore-drill", jsonBody(studentToken, "POST", { detail: "Restored." }))).response.status, 403);
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { backupStatus } = require("../src/services/backups.ts");
  const pool = localTestPool();
  const supervisor = await supervisorSession();
  try {
    await pool.query(`DELETE FROM backup_runs`);
    const now = new Date();
    let status = await backupStatus(pool, now, "disk");
    assert.equal(status.database.last_run, null);
    assert.equal(status.database.missed, true);
    assert.equal(status.uploads.needed, true);
    assert.equal(status.restore_drill.due, true);
    assert.equal((await backupStatus(pool, now, "bucket")).uploads.needed, false, "files in a bucket need no pack");

    // A good backup last night, then a failed try today: the good one is still the last good one.
    await pool.query(
      `INSERT INTO backup_runs (kind, status, started_at, finished_at, object_key, size_bytes, sha256) VALUES
         ('database', 'ok', NOW() - INTERVAL '20 hours', NOW() - INTERVAL '20 hours', 'backups/database/daily/x.dump.age', 1048576, 'aa'),
         ('database', 'failed', NOW() - INTERVAL '1 hour', NOW() - INTERVAL '1 hour', NULL, NULL, NULL)`
    );
    await pool.query(`UPDATE backup_runs SET detail = 'pg_dump stopped with code 1: server version mismatch' WHERE status = 'failed'`);
    status = await backupStatus(pool, now, "disk");
    assert.equal(status.database.last_ok.size_bytes, 1048576);
    assert.equal(status.database.last_run.status, "failed");
    assert.match(status.database.last_run.detail, /version mismatch/);
    assert.equal(status.database.missed, false);
    // Two days on with nothing new: missed.
    assert.equal((await backupStatus(pool, new Date(now.getTime() + 2 * 86_400_000), "disk")).database.missed, true);
    // A pack that started hours ago and never finished.
    await pool.query(`INSERT INTO backup_runs (kind, status, started_at) VALUES ('uploads', 'running', NOW() - INTERVAL '5 hours')`);
    status = await backupStatus(pool, now, "disk");
    assert.equal(status.uploads.last_run.status, "unfinished");
    assert.equal(status.uploads.missed, true);

    // The drill: refused for another role and without a line; recorded, logged, and the card stops asking.
    assert.equal((await jsonRequest("/api/coordinator/backups/restore-drill", jsonBody(supervisor.token, "POST", { detail: "Restored the 17 Oct backup." }))).response.status, 403);
    assert.equal((await jsonRequest("/api/coordinator/backups/restore-drill", jsonBody(coordinatorToken, "POST", { detail: "ok" }))).response.status, 400);
    const recorded = await jsonRequest("/api/coordinator/backups/restore-drill", jsonBody(coordinatorToken, "POST", { detail: "Restored the 17 Oct nightly backup; row counts matched." }));
    assert.equal(recorded.response.status, 201, JSON.stringify(recorded.body));
    const card = (await jsonRequest("/api/coordinator/system-status", { headers: authHeaders(coordinatorToken) })).body.backups;
    assert.equal(card.restore_drill.due, false);
    assert.match(card.restore_drill.last.detail, /row counts matched/);
    assert.equal(card.database.last_run.status, "failed");
    await new Promise((resolve) => setTimeout(resolve, 400));
    const audit = await auditOnceWritten("action=backup.restore_drill&limit=3", authHeaders(coordinatorToken), (entries) => entries.some((entry) => String(entry.details?.detail || "").includes("row counts matched")));
    assert.ok(audit.body.entries.some((entry) => String(entry.details?.detail || "").includes("row counts matched")), JSON.stringify(audit.body.entries.slice(0, 1)));
  } finally {
    await pool.query(`DELETE FROM backup_runs`);
    await pool.end();
  }
});

test("the weekly pack of uploaded files: only in the quiet hours, once a week, every file in an encrypted ZIP, recorded", async (t) => {
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const fsp = require("node:fs/promises");
  const { Readable } = require("node:stream");
  const { unzipSync } = require("fflate");
  const { runUploadsPackIfDue, decryptStream, UPLOADS_WINDOW } = require("../src/services/backups.ts");
  const { localUploadDirectory, fileStoreKind } = require("../src/services/privateFileStore.ts");
  if (fileStoreKind() !== "disk") return t.skip("this test process keeps files in a bucket");
  const { generateIdentity, identityToRecipient } = await import("age-encryption");
  const identity = await generateIdentity();
  const store = await multipartStandIn();
  const pool = localTestPool();
  const folder = localUploadDirectory();
  const marker = `backup-test-${Date.now()}.txt`;
  const env = {
    BACKUP_R2_ACCOUNT_ID: "dev", BACKUP_R2_ACCESS_KEY_ID: "k", BACKUP_R2_SECRET_ACCESS_KEY: "s", BACKUP_R2_BUCKET: "backups",
    BACKUP_R2_ENDPOINT: store.endpoint, BACKUP_AGE_RECIPIENT: await identityToRecipient(identity),
  };
  try {
    await pool.query(`DELETE FROM backup_runs WHERE kind = 'uploads'`);
    await fsp.mkdir(folder, { recursive: true });
    await fsp.writeFile(nodePath.join(folder, marker), "a file to back up");
    // Outside the quiet hours (noon in the Philippines), or with no settings: nothing.
    assert.equal(await runUploadsPackIfDue(pool, { now: new Date("2026-10-18T04:00:00Z"), env }), null);
    assert.equal(await runUploadsPackIfDue(pool, { now: new Date("2026-10-17T19:00:00Z"), env: {} }), null);
    // 03:00 in the Philippines: it starts, and runs on in the background.
    assert.equal(UPLOADS_WINDOW.from, "02:30");
    assert.equal(await runUploadsPackIfDue(pool, { now: new Date("2026-10-17T19:00:00Z"), env }), "started");
    let run;
    for (let i = 0; i < 100; i += 1) {
      run = (await pool.query(`SELECT * FROM backup_runs WHERE kind = 'uploads' ORDER BY id DESC LIMIT 1`)).rows[0];
      if (run && run.status !== "running") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(run.status, "ok", run.detail);
    assert.equal(run.object_key, "backups/uploads/weekly/2026-10-18.zip.age");
    // Encrypted ZIP of every file, the new one among them.
    const kept = store.objects.get(`/backups/${run.object_key}`);
    assert.equal(Number(run.size_bytes), kept.length);
    const opened = [];
    for await (const chunk of await decryptStream(Readable.from([kept]), identity)) opened.push(Buffer.from(chunk));
    const files = unzipSync(new Uint8Array(Buffer.concat(opened)));
    assert.equal(Buffer.from(files[marker]).toString(), "a file to back up");
    // Once a week: the next night it is not due again.
    assert.equal(await runUploadsPackIfDue(pool, { now: new Date("2026-10-18T19:00:00Z"), env }), null);
  } finally {
    await fsp.rm(nodePath.join(folder, marker), { force: true });
    await pool.query(`DELETE FROM backup_runs WHERE kind = 'uploads'`);
    await pool.end();
    await store.close();
  }
});

test("the nightly backup script: pg_dump of the database, encrypted, in the bucket, recorded; it exits 1 and says why when it cannot", async (t) => {
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { spawnSync } = require("node:child_process");
  const { findPgDump } = require("../src/scripts/pg-tools.ts");
  const pool = localTestPool();
  // pg_dump must be as new as the database; an older one on this machine cannot be used here.
  const client = spawnSync(findPgDump(), ["--version"], { encoding: "utf8" });
  const server = (await pool.query(`SHOW server_version_num`)).rows[0].server_version_num;
  const clientMajor = Number((client.stdout || "").match(/(\d+)\./)?.[1] || 0);
  if (client.status !== 0 || clientMajor < Math.floor(Number(server) / 10000)) {
    await pool.end();
    return t.skip(`pg_dump ${clientMajor || "missing"} is older than the database`);
  }
  const { generateIdentity, identityToRecipient } = await import("age-encryption");
  const identity = await generateIdentity();
  const store = await multipartStandIn();
  const databaseUrl = process.env.DATABASE_PUBLIC_URL;
  const run = (env) =>
    new Promise((resolve) => {
      const child = require("node:child_process").spawn(process.execPath, [require.resolve("tsx/cli"), nodePath.join(__dirname, "..", "src", "scripts", "backup-cron.ts")], {
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (out += chunk));
      child.on("close", (code) => resolve({ code, out }));
    });
  try {
    await pool.query(`DELETE FROM backup_runs WHERE kind = 'database'`);
    const settings = {
      BACKUP_DATABASE_URL: databaseUrl,
      BACKUP_R2_ACCOUNT_ID: "dev", BACKUP_R2_ACCESS_KEY_ID: "k", BACKUP_R2_SECRET_ACCESS_KEY: "s", BACKUP_R2_BUCKET: "backups",
      BACKUP_R2_ENDPOINT: store.endpoint, BACKUP_AGE_RECIPIENT: await identityToRecipient(identity),
    };
    const good = await run(settings);
    assert.equal(good.code, 0, good.out);
    assert.doesNotMatch(good.out, /postgres(ql)?:\/\/|AGE-SECRET-KEY/i, "nothing secret is printed");
    const row = (await pool.query(`SELECT * FROM backup_runs WHERE kind = 'database' ORDER BY id DESC LIMIT 1`)).rows[0];
    assert.equal(row.status, "ok");
    assert.match(row.object_key, /^backups\/database\/daily\/\d{4}-\d{2}-\d{2}\.dump\.age$/);
    const kept = store.objects.get(`/backups/${row.object_key}`);
    const { Readable } = require("node:stream");
    const { decryptStream } = require("../src/services/backups.ts");
    const opened = [];
    for await (const chunk of await decryptStream(Readable.from([kept]), identity)) opened.push(Buffer.from(chunk));
    assert.equal(Buffer.concat(opened).subarray(0, 5).toString(), "PGDMP", "a pg_dump custom-format file");

    // Without the key setting: it says so, records the failure, and exits 1.
    const bad = await run({ ...settings, BACKUP_AGE_RECIPIENT: "" });
    assert.equal(bad.code, 1);
    assert.match(bad.out, /Missing: BACKUP_AGE_RECIPIENT/);
    const failed = (await pool.query(`SELECT status, detail FROM backup_runs WHERE kind = 'database' ORDER BY id DESC LIMIT 1`)).rows[0];
    assert.deepEqual([failed.status, /BACKUP_AGE_RECIPIENT/.test(failed.detail)], ["failed", true]);
  } finally {
    await pool.query(`DELETE FROM backup_runs WHERE kind = 'database'`);
    await pool.end();
    await store.close();
  }
});

/*
|--------------------------------------------------------------------------
| ITERATION 16: CHAPTER 9 IMPROVEMENTS
|--------------------------------------------------------------------------
*/

test("live notifications: each event carries its id, and a reconnect is sent what arrived meanwhile in one catch-up", async (t) => {
  require("tsx/cjs");
  const live = require("../src/services/liveNotifications.ts");
  assert.equal(live.readAfter("41"), 41);
  assert.equal(live.readAfter(["7", "8"]), 7);
  assert.equal(live.readAfter("abc"), null);
  assert.equal(live.readAfter(undefined), null);
  // A published event names its id, so the browser can say where it got to.
  const written = [];
  const fake = { write: (text) => written.push(text), end: () => {}, writableEnded: false, destroyed: false };
  const stop = live.registerNotificationStream({ role: "coordinator", id: "C-test" }, fake);
  live.publishNotification({ role: "coordinator", id: "C-test" }, { id: 905, title: "T", message: "M", type: "info", created_at: "2026-10-18T00:00:00Z" });
  stop();
  assert.match(written.join(""), /^id: 905\nevent: notification\ndata: /m);

  if (needsWrites(t)) return;
  const pool = localTestPool();
  const coordinatorId = String((await login("coordinator", coordinatorEmail, coordinatorPassword)).coordinator.coordinator_id);
  const made = [];
  try {
    const insert = async (title) =>
      (await pool.query(`INSERT INTO notifications (coordinator_id, title, message, type, is_read) VALUES ($1, $2, 'Catch-up test.', 'info', FALSE) RETURNING id`, [coordinatorId, title])).rows[0].id;
    const before = await insert("Catch-up test, already seen");
    made.push(before);
    const missedA = await insert("Catch-up test, missed A");
    const missedB = await insert("Catch-up test, missed B");
    made.push(missedA, missedB);
    // Reconnecting after "before": one catch-up event with the two that came after, oldest first.
    const response = await fetch(new URL(`/api/events?after=${before}`, apiBaseUrl), { headers: authHeaders(coordinatorToken) });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    let text = "";
    const until = Date.now() + 5000;
    while (!/event: catchup/.test(text) && Date.now() < until) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    await reader.cancel();
    const block = text.split("\n\n").find((part) => part.includes("event: catchup"));
    assert.ok(block, text);
    assert.match(block, new RegExp(`^id: ${missedB}$`, "m"), "the catch-up carries the newest id");
    const data = JSON.parse(block.match(/^data: (.+)$/m)[1]);
    const mine = data.notifications.filter((item) => String(item.title).startsWith("Catch-up test"));
    assert.deepEqual(mine.map((item) => item.id), [missedA, missedB]);
    assert.equal(data.more, false);
    // A first connection (no after) is sent nothing extra; someone else's notifications are never in it.
    const others = await live.missedNotifications(pool, { role: "student", id: "NOBODY" }, before);
    assert.deepEqual(others.notifications, []);
  } finally {
    if (made.length) await pool.query(`DELETE FROM notifications WHERE id = ANY($1::int[])`, [made]);
    await pool.end();
  }
});

test("scheduled loops: one server at a time takes a loop's round, and the lock is let go after it", async (t) => {
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { withLoopLock, LOOP_LOCKS } = require("../src/services/loopLock.ts");
  assert.equal(new Set(Object.values(LOOP_LOCKS)).size, Object.keys(LOOP_LOCKS).length, "one number per loop");
  const pool = localTestPool();
  try {
    let release;
    const holding = new Promise((resolve) => (release = resolve));
    const first = withLoopLock(pool, 7_031_199, async () => {
      await holding;
      return "first";
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    // A second server meanwhile: skipped.
    assert.equal(await withLoopLock(pool, 7_031_199, async () => "second"), null);
    release();
    assert.equal(await first, "first");
    // Free again once the round is over.
    assert.equal(await withLoopLock(pool, 7_031_199, async () => "third"), "third");
  } finally {
    await pool.end();
  }
});

test("audit: a message records who wrote to whom and about what, never the subject or the words; a rejection records its kind", async (t) => {
  if (needsWrites(t)) return;
  const supervisor = await supervisorSession();
  const words = `Audit test message ${Date.now()}`;
  const sent = await jsonRequest("/api/messages", jsonBody(coordinatorToken, "POST", {
    to_role: "supervisor",
    to_id: String(supervisor.supervisor.supervisor_id),
    subject: `Private subject ${words}`,
    body: `Private words: ${words}. Please check the logs of this week.`,
  }));
  assert.equal(sent.response.status, 201, JSON.stringify(sent.body));
  const reply = await jsonRequest(`/api/messages/threads/${sent.body.thread_id}`, jsonBody(supervisor.token, "POST", { body: `A reply to ${words}, with private words.` }));
  assert.equal(reply.response.status, 201, JSON.stringify(reply.body));

  const f = await rejectionFixture("AUD16");
  try {
    const log = await f.log({ daysAgo: 1, open: false });
    const rejected = await jsonRequest(`/api/attendance/${log}/status`, jsonBody(f.supervisor.token, "PATCH", { status: "Rejected", reason: "No one was at the site that day.", expected_status: "Pending" }));
    assert.equal(rejected.response.status, 200, JSON.stringify(rejected.body));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const read = async (action) => (await jsonRequest(`/api/coordinator/audit?action=${action}&limit=10`, { headers: authHeaders(coordinatorToken) })).body.entries;
    const send = (await read("message.send")).find((entry) => String(entry.entity_id) === String(sent.body.thread_id));
    assert.ok(send, "the message is in the audit log");
    assert.equal(send.details.to_role, "supervisor");
    assert.equal(typeof send.details.email, "string", "whether it was also emailed");
    const replied = (await read("message.reply")).find((entry) => String(entry.entity_id) === String(sent.body.thread_id));
    assert.ok(replied, "the reply is in the audit log");
    for (const entry of [send, replied]) {
      assert.doesNotMatch(JSON.stringify(entry), /Private|private words/, "never the subject or the words");
    }
    const rejection = (await read("attendance.reject")).find((entry) => String(entry.entity_id) === String(log))
      ?? (await read("attendance.rejected")).find((entry) => String(entry.entity_id) === String(log));
    assert.ok(rejection, "the rejection is in the audit log");
    assert.equal(rejection.details.rejection, "attendance", "the whole log, not only its photo");
  } finally {
    const pool = localTestPool();
    await pool.query(`DELETE FROM messages WHERE thread_id = $1`, [sent.body.thread_id]).catch(() => undefined);
    await pool.query(`DELETE FROM message_threads WHERE id = $1`, [sent.body.thread_id]).catch(() => undefined);
    await pool.end();
    await f.cleanup();
  }
});

test("Railway checks the readiness route when it deploys the backend", () => {
  // The settings are code since 2026-11-27 (.railway/railway.ts; railway.json is gone): the API's
  // deploy block, read as text, keeps the ready check and the migrations before each deploy.
  const fs = require("node:fs");
  const source = fs.readFileSync(nodePath.join(__dirname, "..", "..", ".railway", "railway.ts"), "utf8");
  const api = source.slice(source.indexOf('service("INTERNet_updated"'), source.indexOf('service("backup"'));
  assert.ok(api.length > 0, "the API service is in .railway/railway.ts");
  assert.match(api, /healthcheckPath: "\/api\/health\/ready"/);
  assert.match(api, /preDeployCommand: \["npm run db:migrate"\]/);
});


/*
|--------------------------------------------------------------------------
| Iteration 18: the day's rules, half-day absences, the institution's lines
|--------------------------------------------------------------------------
*/

/** The rules at exact times, on Monday 19 October 2026 (an 08:00 to 17:00 shift unless said). */
test("the day's rules: the window, the credited start, late from the minute, and the afternoon-only day", () => {
  require("tsx/cjs");
  const { planDay, judgeTimeIn, judgeLunch, lunchLateMinutes, correctedTime, DEFAULT_DAY_RULES, readDayRuleSettings } = require("../src/services/dayRules.ts");
  const { phMoment } = require("../src/services/phTime.ts");
  const day = "2026-10-19";
  const at = (time) => phMoment(day, time);
  const plan = planDay(day, { start: "08:00", end: "17:00" }, null);
  assert.equal(plan.kind, "full");
  assert.equal(plan.lunchStart, "12:00", "a shift over noon takes the default lunch");
  assert.equal(plan.lunchEnd, "13:00");
  assert.equal(plan.opensAt, at("07:30").toISOString());
  assert.equal(plan.pmCutoff, at("12:00").toISOString());
  assert.equal(plan.pmOpensAt, at("12:30").toISOString());

  // Refused before the window, with when it opens.
  const early = judgeTimeIn(plan, at("07:29:59"));
  assert.equal(early.ok, false);
  assert.equal(early.code, "TOO_EARLY");
  assert.equal(early.opensAt, at("07:30").toISOString());
  assert.match(early.message, /7:30 AM/);

  // 07:30 to 07:59: hours count from 08:00, and it is on time.
  for (const time of ["07:30", "07:45", "07:59:59"]) {
    const verdict = judgeTimeIn(plan, at(time));
    assert.equal(verdict.ok, true, time);
    assert.equal(verdict.session, "full");
    assert.equal(verdict.creditedFrom.toISOString(), at("08:00").toISOString(), `${time} is credited from 08:00`);
    assert.equal(verdict.lateMinutes, 0);
    assert.equal(verdict.scheduledStart, "08:00");
  }

  // Late from the start minute, seconds ignored.
  assert.equal(judgeTimeIn(plan, at("08:00:59")).lateMinutes, 0, "08:00:59 is on time");
  const late = judgeTimeIn(plan, at("08:01:00"));
  assert.equal(late.lateMinutes, 1, "08:01 is late");
  assert.equal(late.creditedFrom.toISOString(), at("08:01").toISOString(), "a late time-in counts from itself");
  assert.equal(judgeTimeIn(plan, at("09:15:30")).lateMinutes, 75);

  // A grace setting moves "late", not what late_minutes counts from.
  const graced = { ...DEFAULT_DAY_RULES, lateGraceMin: 5 };
  assert.equal(judgeTimeIn(plan, at("08:05:59"), graced).lateMinutes, 0);
  assert.equal(judgeTimeIn(plan, at("08:06"), graced).lateMinutes, 6);
  // Seconds counted when the rule says so.
  assert.equal(judgeTimeIn(plan, at("08:00:01"), { ...DEFAULT_DAY_RULES, lateIgnoresSeconds: false }).lateMinutes, 1);

  // No log by 12:00: the afternoon only. 12:10 is refused (opens 12:30).
  const noon = judgeTimeIn(plan, at("12:10"));
  assert.equal(noon.ok, false);
  assert.equal(noon.code, "TOO_EARLY");
  assert.equal(noon.opensAt, at("12:30").toISOString());
  assert.match(noon.message, /afternoon/);
  assert.equal(judgeTimeIn(plan, at("12:00")).ok, false, "from the lunch start, the morning is gone");
  const pm = judgeTimeIn(plan, at("12:40"));
  assert.equal(pm.ok, true);
  assert.equal(pm.session, "pm");
  assert.equal(pm.creditedFrom.toISOString(), at("13:00").toISOString(), "12:40 counts from 13:00");
  assert.equal(pm.lateMinutes, 0);
  assert.equal(pm.scheduledStart, "13:00");
  const pmLate = judgeTimeIn(plan, at("13:05"));
  assert.equal(pmLate.session, "pm");
  assert.equal(pmLate.lateMinutes, 5, "13:05 is late against the lunch end");
  assert.equal(judgeTimeIn(plan, at("11:59:59")).session, "full", "just before the lunch start, still the full day");

  // No lunch on an afternoon-only day; a full day or a log from before the rules has one.
  assert.equal(judgeLunch("pm", plan).code, "NO_LUNCH_ON_PM");
  assert.equal(judgeLunch("full", plan).ok, true);
  assert.equal(judgeLunch(null, null).ok, true);
  // Back after 13:00 is marked, for display only.
  assert.equal(lunchLateMinutes(plan, at("12:58")), 0);
  assert.equal(lunchLateMinutes(plan, at("13:12:40")), 12);

  // A 13:00 to 17:00 shift is the afternoon from the start: never a morning to miss.
  const afternoon = planDay(day, { start: "13:00", end: "17:00" }, null);
  assert.equal(afternoon.kind, "pm");
  assert.equal(afternoon.pmCutoff, null);
  assert.equal(afternoon.lunchStart, null, "no lunch");
  assert.equal(judgeTimeIn(afternoon, at("12:29")).code, "TOO_EARLY");
  const afternoonIn = judgeTimeIn(afternoon, at("12:30"));
  assert.equal(afternoonIn.session, "pm");
  assert.equal(afternoonIn.creditedFrom.toISOString(), at("13:00").toISOString());
  assert.equal(judgeLunch("pm", afternoon).code, "NO_LUNCH_ON_PM");

  // An 08:00 to 12:00 shift is the morning: two steps, no lunch.
  const morning = planDay(day, { start: "08:00", end: "12:00" }, null);
  assert.equal(morning.kind, "am");
  assert.equal(morning.lunchStart, null);
  assert.equal(morning.pmCutoff, null);
  const morningIn = judgeTimeIn(morning, at("11:00"));
  assert.equal(morningIn.session, "am");
  assert.equal(morningIn.lateMinutes, 180);
  assert.equal(judgeLunch("am", morning).code, "NO_LUNCH_ON_AM");

  // A schedule's own lunch window replaces the default.
  const own = planDay(day, { start: "07:00", end: "16:00", lunchStart: "11:00", lunchEnd: "11:30" }, null);
  assert.equal(own.lunchStart, "11:00");
  assert.equal(own.pmOpensAt, at("11:00").toISOString(), "opens 30 minutes before its own lunch end");
  assert.equal(judgeTimeIn(own, at("11:10")).session, "pm");

  // A holiday, and a day off the schedule: any time, nothing late, counted from the time-in.
  for (const [label, holidayPlan] of [
    ["holiday", planDay(day, { start: "08:00", end: "17:00" }, "Bonifacio Day")],
    ["unscheduled", planDay(day, null, null)],
  ]) {
    assert.equal(holidayPlan.kind, label);
    assert.equal(holidayPlan.opensAt, null);
    const verdict = judgeTimeIn(holidayPlan, at("05:10"));
    assert.equal(verdict.ok, true, label);
    assert.equal(verdict.session, "full");
    assert.equal(verdict.lateMinutes, null);
    assert.equal(verdict.creditedFrom.toISOString(), at("05:10").toISOString());
    assert.equal(lunchLateMinutes(holidayPlan, at("15:00")), null);
  }

  // A step sent later is judged at its real time: 07:20 on a phone 5 minutes
  // ahead was really 07:15, before the 07:30 opening, so it is refused.
  const real = correctedTime(at("07:20"), 300);
  assert.equal(real.toISOString(), at("07:15").toISOString());
  assert.equal(judgeTimeIn(plan, real, DEFAULT_DAY_RULES, at("07:20")).code, "TOO_EARLY");
  // A phone 5 minutes behind at 07:27 was really at 07:32: allowed, credited from 08:00.
  const behind = judgeTimeIn(plan, correctedTime(at("07:27"), -300), DEFAULT_DAY_RULES, at("07:27"));
  assert.equal(behind.ok, true);
  assert.equal(behind.creditedFrom.toISOString(), at("08:00").toISOString());

  // The numbers come from attendance_rules; nonsense keeps the default.
  const read = readDayRuleSettings([
    { key: "early_window_min", value: "45" },
    { key: "late_grace_min", value: "-3" },
    { key: "late_ignores_seconds", value: "false" },
    { key: "default_lunch_start", value: "12:30" },
    { key: "default_lunch_end", value: "12:00" },
  ]);
  assert.equal(read.earlyWindowMin, 45);
  assert.equal(read.lateGraceMin, 0);
  assert.equal(read.lateIgnoresSeconds, false);
  assert.equal(read.defaultLunchStart, "12:00", "a lunch that ends before it starts falls back to the defaults");
  assert.equal(planDay(day, { start: "08:00", end: "17:00" }, null, read).opensAt, at("07:15").toISOString());
});

test("a schedule day may carry its own lunch window, inside the shift", () => {
  require("tsx/cjs");
  const { readSchedule, scheduleKey } = require("../src/services/schedules.ts");
  const ok = readSchedule([{ day: "Monday", start_time: "08:00", end_time: "17:00", lunch_start: "11:30", lunch_end: "12:30" }]);
  assert.equal(ok.days[0].lunchStart, "11:30");
  assert.equal(ok.days[0].lunchEnd, "12:30");
  assert.match(scheduleKey(ok.days), /lunch 11:30-12:30/);
  assert.equal("lunchStart" in readSchedule([{ day: "Monday", start_time: "08:00", end_time: "17:00" }]).days[0], false, "a day without one keeps its old shape");
  assert.match(readSchedule([{ day: "Monday", start_time: "08:00", end_time: "17:00", lunch_start: "11:30" }]).problem, /both lunch times/);
  assert.match(readSchedule([{ day: "Monday", start_time: "08:00", end_time: "12:00", lunch_start: "12:00", lunch_end: "13:00" }]).problem, /inside the shift/);
});


test("time-in routes follow the day's rules: refused before the window, credited from the start, late marked, and the day's times returned", async (t) => {
  if (needsWrites(t)) return;
  const f = await dayRulesFixture("RULES");
  try {
    // A shift 45 minutes away: the camera time-in is refused before the camera check is spent.
    // Each shift here has its lunch after now, so the morning is never gone yet.
    const far = await f.shift(45, 70, [55, 60]);
    if (!far) return t.skip("too near midnight to build a shift around now");
    const refused = await f.cameraTimeIn();
    assert.equal(refused.response.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "TOO_EARLY");
    assert.equal(new Date(refused.body.opensAt).getTime(), new Date(refused.body.day.opensAt).getTime());
    assert.equal(refused.body.day.shiftStart, far.start);

    // The student's attendance list carries today's times, worked out by the server.
    const listed = await jsonRequest(`/api/attendance/${encodeURIComponent(f.sid)}`, { headers: authHeaders(f.mine.token) });
    assert.equal(listed.response.status, 200);
    assert.equal(listed.body.today.date, f.phToday());
    assert.equal(listed.body.today.shiftStart, far.start);
    assert.equal(typeof listed.body.today.opensAt, "string");

    // A refused time-in did not spend its camera check: the same rules refuse again, not "used".
    const again = await f.cameraTimeIn();
    assert.equal(again.body.code, "TOO_EARLY");
    // Without a camera check, that is what is refused first.
    const noCheck = await f.cameraTimeIn({ check: false });
    assert.equal(noCheck.response.status, 400);
    assert.match(noCheck.body.message, /camera check/);

    // Inside the window (start in 10 minutes): the camera time-in is recorded, credited from the start.
    const near = await f.shift(10, 40, [25, 30]);
    if (!near) return t.skip("too near midnight");
    const recorded = await f.cameraTimeIn();
    assert.equal(recorded.response.status, 201, JSON.stringify(recorded.body));
    assert.equal(recorded.body.attendance.scheduled_start, near.start);
    assert.equal(recorded.body.attendance.late_minutes, 0);
    await f.clearLogs();

    // In person, early: credited from the start, on time.
    const early = await f.recordInPerson();
    assert.equal(early.response.status, 201, JSON.stringify(early.body));
    assert.equal(early.body.attendance.late_minutes, 0);
    assert.equal(early.body.attendance.scheduled_start, near.start);
    const credited = await f.pool.query(`SELECT TO_CHAR(credited_from, 'HH24:MI') AS credited, session FROM attendance WHERE id = $1`, [early.body.attendance.id]);
    assert.equal(credited.rows[0].credited, near.start, "hours count from the start, not the early arrival");
    // Timing out before the start renders no hours, never fewer than none.
    const out = await jsonRequest(`/api/attendance/${early.body.attendance.id}/time-out`, jsonBody(f.mine.token, "PUT", {}));
    assert.equal(out.response.status, 200, JSON.stringify(out.body));
    assert.equal(Number(out.body.attendance.hours), 0);
    await f.clearLogs();

    // In person, 61 minutes after the start: late, counted from the time-in.
    const started = await f.shift(-61, 40, [25, 30]);
    if (!started) return t.skip("too near midnight");
    const lateIn = await f.recordInPerson();
    assert.equal(lateIn.response.status, 201, JSON.stringify(lateIn.body));
    assert.ok(lateIn.body.attendance.late_minutes >= 61 && lateIn.body.attendance.late_minutes <= 62, String(lateIn.body.attendance.late_minutes));
    const lateRow = await f.pool.query(`SELECT credited_from = time_in AS from_time_in FROM attendance WHERE id = $1`, [lateIn.body.attendance.id]);
    assert.equal(lateRow.rows[0].from_time_in, true);
  } finally {
    await f.cleanup();
  }
});

test("a day with no time-in by the lunch start is afternoon-only: its own window, credited from the lunch end, and no lunch steps", async (t) => {
  if (needsWrites(t)) return;
  const f = await dayRulesFixture("PMDAY");
  try {
    // A shift over noon (from before 12:00 to after 13:00), whose lunch began
    // an hour ago and ends in 45 minutes: the afternoon opens in 15.
    const from = f.hhmm(Math.min(f.nowMinutes - 120, 11 * 60));
    const to = f.hhmm(Math.max(f.nowMinutes + 50, 13 * 60));
    if (f.nowMinutes < 120 || f.nowMinutes > 23 * 60 + 9) return t.skip("too near midnight to build a shift around now");
    const before = await f.shift(from, to, [-60, 45]);
    const refused = await f.cameraTimeIn();
    assert.equal(refused.response.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "TOO_EARLY");
    assert.match(refused.body.message, /afternoon/);
    assert.equal(refused.body.opensAt, refused.body.day.pmOpensAt);

    // Lunch ends in 20 minutes: the afternoon is open, credited from the lunch end.
    const open = await f.shift(from, to, [-60, 20]);
    const pm = await f.recordInPerson();
    assert.equal(pm.response.status, 201, JSON.stringify(pm.body));
    assert.equal(pm.body.attendance.session, "pm");
    assert.equal(pm.body.attendance.scheduled_start, open.lunchEnd);
    assert.equal(pm.body.attendance.late_minutes, 0);
    const lunch = await jsonRequest(`/api/attendance/${pm.body.attendance.id}/break`, jsonBody(f.mine.token, "PUT", {}));
    assert.equal(lunch.response.status, 409);
    assert.equal(lunch.body.code, "NO_LUNCH_ON_PM");
    await f.clearLogs();

    // Lunch ended 10 minutes ago: late by 10, against the lunch end.
    await f.shift(from, to, [-60, -10]);
    const late = await f.recordInPerson();
    assert.equal(late.body.attendance.session, "pm");
    assert.ok([10, 11].includes(late.body.attendance.late_minutes), String(late.body.attendance.late_minutes));
    await f.clearLogs();

    // A log from before the rules (no session) keeps its lunch steps, as before.
    const old = (await f.pool.query(
      `INSERT INTO attendance (student_id, date, time_in, status) VALUES ($1, $2::date, NOW() - INTERVAL '2 hours', 'Pending') RETURNING id`,
      [f.sid, f.phToday()]
    )).rows[0].id;
    const oldLunch = await jsonRequest(`/api/attendance/${old}/break`, jsonBody(f.mine.token, "PUT", {}));
    assert.equal(oldLunch.response.status, 200, JSON.stringify(oldLunch.body));
    const back = await jsonRequest(`/api/attendance/${old}/break-end`, jsonBody(f.mine.token, "PUT", {}));
    assert.equal(back.response.status, 200);
    assert.equal(back.body.attendance.lunch_late_minutes, null, "nothing is marked on a log from before the rules");
  } finally {
    await f.cleanup();
  }
});

test("an offline time-in is judged at its real time: the phone's time less its clock gap", async (t) => {
  if (needsWrites(t)) return;
  const f = await dayRulesFixture("OFFRULE");
  try {
    // The shift opens in 4 minutes. Pressed a minute ago on a phone 5 minutes
    // ahead: really 6 minutes ago, 10 before the opening. Refused.
    const shift = await f.shift(34, 60, [45, 50]);
    if (!shift) return t.skip("too near midnight to build a shift around now");
    const now = Date.now();
    const refused = await jsonRequest("/api/attendance/offline-time-in", jsonBody(f.mine.token, "POST", {
      occurred_at: new Date(now - 60_000).toISOString(),
      client_sent_at: new Date(now + 5 * 60_000).toISOString(),
      client_request_id: require("node:crypto").randomUUID(),
    }));
    assert.equal(refused.response.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "TOO_EARLY");
    // Pressed just now on a phone whose clock is right: 4 minutes early, refused too.
    const rightClock = await jsonRequest("/api/attendance/offline-time-in", jsonBody(f.mine.token, "POST", {
      occurred_at: new Date(now).toISOString(),
      client_sent_at: new Date(now).toISOString(),
      client_request_id: require("node:crypto").randomUUID(),
    }));
    assert.equal(rightClock.body.code, "TOO_EARLY");
    // Once open (the start 20 minutes away), it is added and credited from the start.
    const open = await f.shift(20, 60, [45, 50]);
    const added = await jsonRequest("/api/attendance/offline-time-in", jsonBody(f.mine.token, "POST", {
      occurred_at: new Date(now).toISOString(),
      client_sent_at: new Date(now).toISOString(),
      client_request_id: require("node:crypto").randomUUID(),
    }));
    assert.equal(added.response.status, 201, JSON.stringify(added.body));
    assert.equal(added.body.attendance.session, open.start >= "12:00" ? "pm" : open.end <= "12:00" ? "am" : "full", "its lunch is still to come");
    assert.equal(added.body.attendance.scheduled_start, open.start);
    assert.equal(added.body.attendance.late_minutes, 0);
  } finally {
    await f.cleanup();
  }
});

test("a two-week pattern's day is read by its week", async (t) => {
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { loadDayPlan } = require("../src/services/dayRules.ts");
  const { mondayOf } = require("../src/services/schedulePattern.ts");
  const pool = localTestPool();
  const sid = `PATTERN-${Date.now()}`;
  try {
    const anchor = mondayOf("2026-10-19");
    await pool.query(
      `INSERT INTO students (student_id, email, password, name, is_active, schedule_weeks, schedule_anchor, campus_id) VALUES ($1, $2, 'x', 'Pattern Rules', TRUE, 2, $3::date, (SELECT id FROM campuses WHERE code = 'LN'))`,
      [sid, `${sid.toLowerCase()}@dayrules.test`, anchor]
    );
    await pool.query(
      `INSERT INTO ojt_schedule (student_id, week, day, start_time, end_time, hours, is_active) VALUES
         ($1, 1, 'Monday', '08:00', '17:00', 8, TRUE), ($1, 2, 'Monday', '13:00', '17:00', 4, TRUE)`,
      [sid]
    );
    const weekOne = await loadDayPlan(pool, sid, "2026-10-19");
    assert.equal(weekOne.kind, "full");
    assert.equal(weekOne.shiftStart, "08:00");
    const weekTwo = await loadDayPlan(pool, sid, "2026-10-26");
    assert.equal(weekTwo.kind, "pm", "week 2's Monday is an afternoon shift");
    assert.equal(weekTwo.shiftStart, "13:00");
    assert.equal((await loadDayPlan(pool, sid, "2026-11-02")).kind, "full", "week 1 again");
    assert.equal((await loadDayPlan(pool, sid, "2026-10-20")).kind, "unscheduled", "Tuesday is not on it");
  } finally {
    await pool.query(`DELETE FROM ojt_schedule WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.end();
  }
});

test("absences by part of a day: a morning and an afternoon may both be filed; a whole day may not sit beside either", async (t) => {
  if (needsWrites(t)) return;
  const f = await dayRulesFixture("HALF");
  const file = (date, part, reason = "Medical appointment in town") =>
    jsonRequest("/api/absences", jsonBody(f.mine.token, "POST", { date, reason, ...(part ? { part } : {}) }));
  try {
    const first = shiftDay(f.phToday(), 3);
    const second = shiftDay(f.phToday(), 4);
    const am = await file(first, "am");
    assert.equal(am.response.status, 201, JSON.stringify(am.body));
    assert.equal(am.body.absence.part, "am");
    assert.equal((await file(first, "pm")).response.status, 201, "the afternoon beside the morning");
    const whole = await file(first);
    assert.equal(whole.response.status, 409, "a whole day beside its halves");
    assert.equal((await file(second)).body.absence.part, "day", "no part is the whole day, as before");
    assert.equal((await file(second, "am")).response.status, 409, "a half beside the whole day");
    assert.equal((await file(second, "noon")).response.status, 400);

    // The database refuses it too, whatever writes it.
    await assert.rejects(
      f.pool.query(`INSERT INTO absences (student_id, date, reason, part) VALUES ($1, $2::date, 'Direct', 'day')`, [f.sid, first]),
      (error) => error.code === "23505"
    );

    // An afternoon-only log leaves the morning to file; a full-day log leaves nothing.
    const today = f.phToday();
    const log = (await f.pool.query(
      `INSERT INTO attendance (student_id, date, time_in, status, session) VALUES ($1, $2::date, NOW(), 'Pending', 'pm') RETURNING id`,
      [f.sid, today]
    )).rows[0].id;
    assert.equal((await file(today, "am")).response.status, 201, "the missed morning of an afternoon-only day");
    assert.equal((await file(today, "pm")).response.status, 409, "not the afternoon that was worked");
    await f.pool.query(`UPDATE attendance SET session = 'full' WHERE id = $1`, [log]);
    await f.pool.query(`DELETE FROM absences WHERE student_id = $1 AND date = $2::date`, [f.sid, today]);
    assert.equal((await file(today, "am")).response.status, 409, "a full day worked has no absent half");

    // A missed photo redo still adds a whole-day Unexcused absence, and not beside a half filed already.
    const { closeMissedRedos } = require("../src/services/photoRedo.ts");
    const redoDay = shiftDay(today, -2);
    await f.pool.query(
      `INSERT INTO attendance (student_id, date, time_in, time_out, status, photo_redo_status) VALUES ($1, $2::date, $2::date + TIME '08:00', $2::date + TIME '17:00', 'Pending', 'required')`,
      [f.sid, redoDay]
    );
    await closeMissedRedos(f.pool, async () => undefined);
    const added = await f.pool.query(`SELECT part, status FROM absences WHERE student_id = $1 AND date = $2::date`, [f.sid, redoDay]);
    assert.deepEqual(added.rows, [{ part: "day", status: "Unexcused" }]);
  } finally {
    await f.cleanup();
  }
});

test("the institution's lines: coordinator only, checked, audited, and restored", async () => {
  const path = "/api/coordinator/institution";
  assert.equal((await jsonRequest(path)).response.status, 401);
  assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403);
  const read = await jsonRequest(path, { headers: authHeaders(coordinatorToken) });
  assert.equal(read.response.status, 200);
  const original = read.body.institution;
  for (const field of ["republic_line", "university_name", "campus_name", "locality_line", "seal_asset"]) {
    assert.equal(typeof original[field], "string", field);
  }
  const put = (body, token = coordinatorToken) => jsonRequest(path, jsonBody(token, "PUT", body));
  assert.equal((await put({ ...original }, studentToken)).response.status, 403);
  assert.equal((await put({ ...original, campus_name: " " })).response.status, 400);
  const changed = await put({ ...original, campus_name: "LINGAYEN  CAMPUS (TEST)" });
  assert.equal(changed.response.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.institution.campus_name, "LINGAYEN CAMPUS (TEST)", "spaces tidied");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const audit = await auditOnceWritten("action=institution.edit&limit=5", authHeaders(coordinatorToken), (entries) => entries.some((entry) => String(entry.details?.campus_name).includes("CAMPUS (TEST)")));
  assert.ok(audit.body.entries.some((entry) => String(entry.details.campus_name).includes("CAMPUS (TEST)")), "the change is audited");
  const restored = await put({
    republic_line: original.republic_line,
    university_name: original.university_name,
    campus_name: original.campus_name,
    locality_line: original.locality_line,
  });
  assert.equal(restored.body.institution.campus_name, original.campus_name);
});

test("a program's formal name is saved with it, and audited", async () => {
  const academics = await jsonRequest("/api/coordinator/academics", { headers: authHeaders(coordinatorToken) });
  assert.equal(academics.response.status, 200);
  const lingayen = (await jsonRequest("/api/coordinator/campuses", { headers: authHeaders(coordinatorToken) })).body.campuses.find((item) => item.code === "LN").id;
  const lingayenPrograms = academics.body.programs.filter((row) => row.campus_id === lingayen);
  const program = lingayenPrograms.find((row) => row.short_code === "BSIT") ?? lingayenPrograms[0];
  assert.ok(program, "the seeded catalogue has a program");
  assert.ok("formal_name" in program);
  if (program.short_code === "BSIT") {
    assert.equal(program.formal_name, "Bachelor of Science in Information Technology", "filled in by migration 068");
  }
  const before = program.formal_name;
  const put = (formal) => jsonRequest(`/api/coordinator/programs/${program.id}`, jsonBody(coordinatorToken, "PUT", { formal_name: formal }));
  assert.equal((await put("x".repeat(201))).response.status, 400);
  const saved = await put("Bachelor of Science in Testing");
  assert.equal(saved.response.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.program.formal_name, "Bachelor of Science in Testing");
  assert.equal(saved.body.program.name, program.name, "nothing else changes");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const audit = await auditOnceWritten("action=program.edit&limit=5", authHeaders(coordinatorToken), (entries) => entries.some((entry) => entry.details?.formal_name === "Bachelor of Science in Testing"));
  assert.ok(audit.body.entries.some((entry) => entry.details.formal_name === "Bachelor of Science in Testing"));
  await put(before);
});

/*
|--------------------------------------------------------------------------
| Iteration 19: brand kit v4
|--------------------------------------------------------------------------
*/

test("every text pair in the role palettes and the status colours meets WCAG contrast", () => {
  require("tsx/cjs");
  const { paletteTextPairs, contrastRatio, ROLE_PALETTES, STATUS_COLORS } = require("../../my-pwa/src/brand/tokens.ts");
  // The formula, against known values: black on white is 21:1, a colour on itself 1:1.
  assert.equal(Math.round(contrastRatio("#000000", "#FFFFFF") * 100) / 100, 21);
  assert.equal(contrastRatio("#A84B0B", "#A84B0B"), 1);
  const pairs = paletteTextPairs();
  assert.equal(pairs.filter((pair) => pair.role !== "all").length, Object.keys(ROLE_PALETTES).length * 8);
  assert.ok(pairs.filter((pair) => pair.role === "all").length >= Object.keys(STATUS_COLORS).length);
  for (const pair of pairs) {
    const needed = pair.large ? 3 : 4.5;
    const ratio = contrastRatio(pair.text, pair.background);
    assert.ok(ratio >= needed, `${pair.role} ${pair.pair}: ${pair.text} on ${pair.background} is ${ratio.toFixed(2)}:1, under ${needed}:1`);
  }
  // Status colours are the same for every role: one set, not one per role.
  for (const palette of Object.values(ROLE_PALETTES)) {
    assert.ok(!("late" in palette) && !("success" in palette), "no role redefines a status colour");
  }
});

test("brand.css carries the role palettes exactly as tokens.ts has them", () => {
  require("tsx/cjs");
  const { ROLE_PALETTES, STATUS_COLORS, WEEKEND_TINT } = require("../../my-pwa/src/brand/tokens.ts");
  const css = fs.readFileSync(nodePath.join(__dirname, "..", "..", "my-pwa", "src", "brand", "brand.css"), "utf8").toLowerCase();
  const names = { primary: "primary", onPrimary: "on-primary", accent: "accent", onAccent: "on-accent", surface: "surface", ink: "ink", chrome: "chrome", onChrome: "on-chrome", decor: "decor" };
  for (const [role, palette] of Object.entries(ROLE_PALETTES)) {
    const block = css.match(new RegExp(String.raw`\[data-role="${role}"\] \{([^}]+)\}`))?.[1];
    assert.ok(block, `brand.css has a [data-role="${role}"] block`);
    for (const [key, variable] of Object.entries(names)) {
      assert.match(block, new RegExp(`--role-${variable}: ${palette[key].toLowerCase()};`), `${role} --role-${variable}`);
    }
  }
  for (const [status, colours] of Object.entries(STATUS_COLORS)) {
    assert.ok(css.includes(`--status-${status}-bg: ${colours.bg.toLowerCase()};`), `--status-${status}-bg`);
    assert.ok(css.includes(`--status-${status}-ink: ${colours.ink.toLowerCase()};`), `--status-${status}-ink`);
  }
  assert.ok(css.includes(`--weekend-tint: ${WEEKEND_TINT.toLowerCase()};`));
  // The brief's late and weekend values.
  assert.equal(STATUS_COLORS.late.bg, "#FDE8E7");
  assert.equal(STATUS_COLORS.late.ink, "#B42318");
  assert.equal(WEEKEND_TINT, "#FFF5F5");
});

test("the seal's smaller copies are the seal, shrunk: square, the sizes named, and the rules in one place", () => {
  require("tsx/cjs");
  const { SEAL } = require("../../my-pwa/src/brand/tokens.ts");
  const assets = nodePath.join(__dirname, "..", "..", "my-pwa", "src", "brand", "assets");
  const size = (file) => {
    const data = fs.readFileSync(nodePath.join(assets, file));
    return [data.readUInt32BE(16), data.readUInt32BE(20)];
  };
  assert.deepEqual(size("psu-seal.png"), [447, 447]);
  assert.deepEqual(size("psu-seal-192.png"), [192, 192]);
  assert.equal(SEAL.clearSpace, 0.25);
  assert.equal(SEAL.minPx, 24);
  assert.equal(SEAL.minPrintMm, 12);
  assert.equal(SEAL.discRatio, 1.12);
  assert.equal(SEAL.lockupToCap, 1.6);
  // The component never draws the seal smaller than the minimum, and gives it its alt text.
  const component = fs.readFileSync(nodePath.join(assets, "..", "PsuSeal.tsx"), "utf8");
  assert.match(component, /Math\.max\(SEAL\.minPx/);
  assert.match(component, /alt=\{decorative \? "" : "Pangasinan State University seal"\}/);
  assert.match(component, /decoding="async"/);
});


/*
|--------------------------------------------------------------------------
| Iteration 20: the Time Record's header, the trainee's signature
|--------------------------------------------------------------------------
*/

/** A PNG with a mark on it, 600 x 200 unless said, as the signature pad makes one. */
function signaturePng(width = 600, height = 200) {
  const zlib = require("node:zlib");
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buffer) => {
    let c = 0xffffffff;
    for (const byte of buffer) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, body) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, "ascii");
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(Buffer.concat([head.subarray(4), body])), 0);
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let x = 10; x < width - 10; x += 1) raw[Math.floor(height / 2) * (width * 4 + 1) + 1 + x * 4 + 3] = 255;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("the signature pad's strokes are SVG path data the server accepts", () => {
  require("tsx/cjs");
  const { strokePath, PAD_WIDTH, PAD_HEIGHT } = require("../../my-pwa/src/lib/signature.ts");
  const { readSignature, SIGNATURE_PNG } = require("../src/routes/timeRecord.ts");
  assert.equal(PAD_WIDTH, SIGNATURE_PNG.width);
  assert.equal(PAD_HEIGHT, SIGNATURE_PNG.height);
  const path = strokePath([{ x: 10, y: 20 }, { x: 30, y: 40 }, { x: 50, y: 20 }, { x: 70, y: 40 }]);
  assert.equal(path, "M10 20 Q30 40 40 30 Q50 20 60 30 L70 40");
  assert.equal(strokePath([{ x: 5, y: 5 }]), "M5 5 L5.1 5.1", "a dot is a stroke too");
  const png = `data:image/png;base64,${signaturePng().toString("base64")}`;
  assert.ok("png" in readSignature({ svg_paths: path, png }));
  assert.match(readSignature({ svg_paths: "", png }).problem, /empty/, "an empty pad is refused");
  assert.ok("png" in readSignature({ svg_paths: "", png, uploaded: true }), "an uploaded image has no strokes");
  assert.match(readSignature({ svg_paths: "<script>", png }).problem, /strokes/);
  assert.match(readSignature({ svg_paths: path, png: "data:image/jpeg;base64,AAAA" }).problem, /PNG/);
  assert.match(readSignature({ svg_paths: path, png: `data:image/png;base64,${signaturePng(300, 100).toString("base64")}` }).problem, /600 by 200/);
});

test("the trainee's signature: saved, replaced, read by their supervisor and a coordinator (audited), kept with a certified month, removed", async (t) => {
  for (const [method, path] of [["GET", "/api/student/signature"], ["PUT", "/api/student/signature"], ["DELETE", "/api/student/signature"]]) {
    assert.equal((await jsonRequest(path, { method })).response.status, 401);
    assert.equal((await jsonRequest(path, { method, headers: authHeaders(coordinatorToken) })).response.status, 403, `${method} ${path} is the student's own`);
  }
  if (needsWrites(t)) return;
  const f = await dayRulesFixture("SIGN");
  const sign = (body, token = f.mine.token) => jsonRequest("/api/student/signature", jsonBody(token, "PUT", body));
  const png = `data:image/png;base64,${signaturePng().toString("base64")}`;
  try {
    assert.equal((await jsonRequest("/api/student/signature", { headers: authHeaders(f.mine.token) })).body.signature, null, "none yet");
    assert.equal((await sign({ svg_paths: "", png })).response.status, 400, "an empty pad");
    const first = await sign({ svg_paths: "M10 20 Q30 40 40 30 L70 40", png });
    assert.equal(first.response.status, 200, JSON.stringify(first.body));
    assert.match(first.body.signature.png, /^data:image\/png;base64,/);
    const second = await sign({ svg_paths: "M1 1 L50 50", png });
    assert.notEqual(second.body.signature.id, first.body.signature.id, "replacing makes a new one");
    const rows = (await f.pool.query(`SELECT id, revoked_at FROM student_signatures WHERE student_id = $1 ORDER BY id`, [f.sid])).rows;
    assert.equal(rows.length, 2);
    assert.ok(rows[0].revoked_at, "the old one is revoked, not deleted");
    assert.equal(rows[1].revoked_at, null);
    const counted = await f.pool.query(`SELECT COUNT(*)::int AS n FROM upload_ledger WHERE account_id = $1 AND kind = 'signature'`, [f.sid]);
    assert.equal(counted.rows[0].n, 2, "each counts against the upload quota");

    // Read by their supervisor and a coordinator; not by another student.
    const path = `/api/students/${encodeURIComponent(f.sid)}/signature`;
    assert.equal((await jsonRequest(path, { headers: authHeaders(f.supervisor.token) })).body.signature.svg_paths, "M1 1 L50 50");
    assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403);
    // Two reads at the same moment still make one audit row (services/audit.ts takes a lock for quiet entries).
    const both = await Promise.all([1, 2, 3].map(() => jsonRequest(path, { headers: authHeaders(coordinatorToken) })));
    assert.deepEqual(both.map((read) => read.response.status), [200, 200, 200]);
    await new Promise((resolve) => setTimeout(resolve, 600));
    const audit = await f.pool.query(`SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'signature.view' AND entity_id = $1`, [f.sid]);
    assert.equal(audit.rows[0].n, 1, "a coordinator's read is audited, once in ten minutes");

    // A certified month keeps the signature it was certified with.
    const month = f.phToday().slice(0, 7);
    await f.pool.query(
      `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status) VALUES ($1, $2::date, $2::date + TIME '08:00', $2::date + TIME '12:00', 4, 'Verified')`,
      [f.sid, `${month}-01`]
    );
    const certified = await jsonRequest("/api/dtr-certifications", jsonBody(f.supervisor.token, "POST", { student_id: f.sid, month }));
    assert.equal(certified.response.status, 201, JSON.stringify(certified.body));
    assert.equal(certified.body.certification.trainee_signature_id, second.body.signature.id);

    // Removed: revoked; the certified month still reads its own.
    assert.equal((await jsonRequest("/api/student/signature", { method: "DELETE", headers: authHeaders(f.mine.token) })).response.status, 200);
    assert.equal((await jsonRequest("/api/student/signature", { headers: authHeaders(f.mine.token) })).body.signature, null);
    const kept = await jsonRequest(`${path}?id=${second.body.signature.id}`, { headers: authHeaders(f.supervisor.token) });
    assert.equal(kept.body.signature.id, second.body.signature.id);
    assert.ok(kept.body.signature.revoked_at);
    assert.equal((await jsonRequest("/api/student/signature", { method: "DELETE", headers: authHeaders(f.mine.token) })).response.status, 404);

    // In the student's own download, as stroke paths, without the stored file's name.
    const exported = await jsonRequest(`/api/students/${encodeURIComponent(f.sid)}/data-export`, { headers: authHeaders(f.mine.token) });
    assert.equal(exported.body.signatures.length, 2);
    assert.ok(!("file_path" in exported.body.signatures[0]));
    // The privacy notice says so; version 2026-1 includes the university's retention terms and DPO contact.
    const { PRIVACY_NOTICE } = require("../src/services/privacy.ts");
    assert.match(JSON.stringify(PRIVACY_NOTICE.sections), /image of your handwriting/);
    assert.equal(PRIVACY_NOTICE.version, "2026-1");
  } finally {
    await f.pool.query(`DELETE FROM dtr_certifications WHERE student_id = $1`, [f.sid]);
    await f.pool.query(`DELETE FROM student_signatures WHERE student_id = $1`, [f.sid]);
    await f.pool.query(`DELETE FROM upload_ledger WHERE account_id = $1`, [f.sid]);
    await f.cleanup();
  }
});

test("the Time Record's header: the institution's lines, the college and formal program, live hours, for who may see the record", async (t) => {
  const path = (id) => `/api/time-record/${encodeURIComponent(id)}/header`;
  assert.equal((await jsonRequest(path(student.student_id))).response.status, 401);
  const own = await jsonRequest(path(student.student_id), { headers: authHeaders(studentToken) });
  assert.equal(own.response.status, 200, JSON.stringify(own.body));
  assert.equal(own.body.institution.university_name, "Pangasinan State University");
  assert.equal(own.body.institution.republic_line, "REPUBLIC OF THE PHILIPPINES");
  assert.equal(own.body.trainee.student_id, student.student_id);
  assert.equal(typeof own.body.trainee.verified_hours, "number");
  assert.equal((await jsonRequest(path("someone-else"), { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest(path(student.student_id), { headers: authHeaders(coordinatorToken) })).response.status, 200);
  if (needsWrites(t)) return;
  const f = await dayRulesFixture("HEADER");
  try {
    // No linked program: no college line, the typed program instead of a formal name.
    await f.pool.query(`UPDATE students SET program = 'BS Something Typed', program_id = NULL, required_hours = 486 WHERE student_id = $1`, [f.sid]);
    let header = (await jsonRequest(path(f.sid), { headers: authHeaders(f.supervisor.token) })).body;
    assert.equal(header.trainee.college, null);
    assert.equal(header.trainee.program, "BS Something Typed");
    assert.equal(header.trainee.program_linked, false);
    assert.equal(header.trainee.required_hours, 486);
    // The coordinator's list finds them under "No linked program".
    const listed = await jsonRequest(`/api/coordinator/students?status=no-program&q=${encodeURIComponent(f.sid)}`, { headers: authHeaders(coordinatorToken) });
    assert.ok(listed.body.students.some((row) => row.student_id === f.sid));
    // Linked: the college and the program's formal name.
    const program = (await f.pool.query(`SELECT p.id, p.name, p.formal_name, c.name AS college FROM programs p JOIN colleges c ON c.id = p.college_id WHERE p.short_code = 'BSIT'`)).rows[0];
    await f.pool.query(`UPDATE students SET program_id = $2 WHERE student_id = $1`, [f.sid, program.id]);
    header = (await jsonRequest(path(f.sid), { headers: authHeaders(f.mine.token) })).body;
    assert.equal(header.trainee.college, program.college);
    assert.equal(header.trainee.program, program.formal_name || program.name);
    const linkedNow = await jsonRequest(`/api/coordinator/students?status=no-program&q=${encodeURIComponent(f.sid)}`, { headers: authHeaders(coordinatorToken) });
    assert.ok(!linkedNow.body.students.some((row) => row.student_id === f.sid));
    // Verified hours are read live.
    await f.pool.query(`INSERT INTO attendance (student_id, date, time_in, time_out, hours, status) VALUES ($1, CURRENT_DATE - 3, NOW(), NOW(), 6.5, 'Verified')`, [f.sid]);
    assert.equal((await jsonRequest(path(f.sid), { headers: authHeaders(f.mine.token) })).body.trainee.verified_hours, 6.5);
  } finally {
    await f.cleanup();
  }
});
