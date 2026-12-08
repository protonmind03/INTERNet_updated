const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");

const API_URL = process.env.API_TEST_URL || process.env.API_BASE_URL || process.env.API_URL || "http://127.0.0.1:5000";
const DATABASE_URL = process.env.DATABASE_PUBLIC_URL || process.env.DATABASE_URL;

async function jsonRequest(urlPath, opts = {}) {
  const res = await fetch(`${API_URL}${urlPath}`, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

describe("Plan E Task 1: Offline daily & weekly report endpoints", () => {
  let pool;
  let studentToken;
  let studentId;
  const suffix = `e1_${Date.now().toString(36)}`;

  before(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    const pwHash = await bcrypt.hash("TestPass1234!", 4);
    const campus = (await pool.query(`SELECT id FROM campuses ORDER BY id ASC LIMIT 1`)).rows[0].id;
    studentId = `STU-${suffix}`;
    const email = `stu.${suffix}@internet.test`;
    await pool.query(
      `INSERT INTO students (student_id, name, email, password, campus_id, is_active, must_change_password)
       VALUES ($1, 'Offline Trainee', $2, $3, $4, TRUE, FALSE)`,
      [studentId, email, pwHash, campus]
    );
    const login = await jsonRequest("/api/login/student", {
      method: "POST",
      body: JSON.stringify({ email, password: "TestPass1234!" }),
    });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    studentToken = login.body.token;
  });

  after(async () => {
    await pool?.end();
  });

  it("daily report: accepted then duplicate for the same key, preserving chosen date (Review Focus #1 & #4)", async () => {
    const key = `daily-key-${suffix}-1`;
    const chosenDate = "2025-03-14"; // deliberately far from server "today"

    const first = await jsonRequest("/api/offline/daily-report", {
      method: "POST",
      headers: { Authorization: `Bearer ${studentToken}` },
      body: JSON.stringify({
        idempotencyKey: key,
        date: chosenDate,
        body: "Configured network switches and documented VLAN table.",
      }),
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.status, "accepted");
    assert.equal(first.body.report.report_date, chosenDate, "date must stay as sent even when server day differs");

    // Replay same key (e.g. from second phone or retry after flaky connection)
    const replay = await jsonRequest("/api/offline/daily-report", {
      method: "POST",
      headers: { Authorization: `Bearer ${studentToken}` },
      body: JSON.stringify({
        idempotencyKey: key,
        date: chosenDate,
        body: "Configured network switches and documented VLAN table.",
      }),
    });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.status, "duplicate");
    assert.equal(replay.body.id, first.body.id);

    // Different key for same date -> 409 conflict with server copy
    const conflict = await jsonRequest("/api/offline/daily-report", {
      method: "POST",
      headers: { Authorization: `Bearer ${studentToken}` },
      body: JSON.stringify({
        idempotencyKey: `daily-key-${suffix}-other`,
        date: chosenDate,
        body: "Different draft for the same day.",
      }),
    });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
    assert.equal(conflict.body.status, "conflict");
    assert.equal(conflict.body.reason, "already_submitted");
    assert.equal(conflict.body.server.id, first.body.id);
    assert.equal(conflict.body.server.report_date, chosenDate);
  });

  it("weekly report: accepted, duplicate replay, already_submitted conflict, and already_noted conflict", async () => {
    const key = `weekly-key-${suffix}-1`;
    const weekStart = "2025-03-10";

    const first = await jsonRequest("/api/offline/weekly-report", {
      method: "POST",
      headers: { Authorization: `Bearer ${studentToken}` },
      body: JSON.stringify({
        idempotencyKey: key,
        weekStart,
        activities: "Assisted IT support desk with workstation imaging.",
        learnings: "Learned PXE boot deployment and inventory tracking.",
      }),
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.status, "accepted");
    assert.equal(first.body.journal.week_start, weekStart);

    // Same key -> duplicate
    const replay = await jsonRequest("/api/offline/weekly-report", {
      method: "POST",
      headers: { Authorization: `Bearer ${studentToken}` },
      body: JSON.stringify({
        idempotencyKey: key,
        weekStart,
        activities: "Assisted IT support desk with workstation imaging.",
        learnings: "Learned PXE boot deployment and inventory tracking.",
      }),
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.status, "duplicate");
    assert.equal(replay.body.id, first.body.id);

    // Mark the journal as noted by supervisor
    await pool.query(
      `UPDATE journals SET status = 'Noted', reviewed_by_supervisor_id = 'SUP-1', reviewed_at = NOW() WHERE id = $1`,
      [first.body.id]
    );

    // New key for already-noted week -> 409 conflict with reason = already_noted
    const notedConflict = await jsonRequest("/api/offline/weekly-report", {
      method: "POST",
      headers: { Authorization: `Bearer ${studentToken}` },
      body: JSON.stringify({
        idempotencyKey: `weekly-key-${suffix}-2`,
        weekStart,
        activities: "Updated offline draft after supervisor already noted.",
        learnings: "Should be refused with already_noted.",
      }),
    });
    assert.equal(notedConflict.status, 409, JSON.stringify(notedConflict.body));
    assert.equal(notedConflict.body.status, "conflict");
    assert.equal(notedConflict.body.reason, "already_noted");
    assert.equal(notedConflict.body.server.id, first.body.id);
  });
});
