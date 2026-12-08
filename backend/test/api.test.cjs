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

let student;
let studentToken;
let coordinator;
let coordinatorToken;

before(async () => {
  const [studentLogin, coordinatorLogin] = await Promise.all([
    login("student", studentEmail, studentPassword),
    login("coordinator", coordinatorEmail, coordinatorPassword),
  ]);

  student = studentLogin.student;
  studentToken = studentLogin.token;
  coordinator = coordinatorLogin.coordinator;
  coordinatorToken = coordinatorLogin.token;
  assert.equal(typeof student.student_id, "string");
  assert.equal(typeof coordinator.coordinator_id, "string");
});

test("student login does not expose the stored password", () => {
  assert.equal(Object.hasOwn(student, "password"), false);
});

test("protected student APIs reject anonymous requests", async () => {
  const paths = [
    `/api/attendance/${encodeURIComponent(student.student_id)}`,
    `/api/notifications/student/${encodeURIComponent(student.student_id)}`,
  ];

  for (const path of paths) {
    const { response } = await jsonRequest(path);
    assert.equal(response.status, 401, `${path} should require a token`);
  }
});

test("live notification streams require a valid role token", async () => {
  const anonymous = await jsonRequest("/api/events");
  assert.equal(anonymous.response.status, 401);

  const response = await fetch(new URL("/api/events", apiBaseUrl), {
    headers: authHeaders(coordinatorToken),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") || "", /text\/event-stream/);
  const reader = response.body.getReader();
  const firstEvent = await reader.read();
  assert.match(
    new TextDecoder().decode(firstEvent.value),
    /event: connected/
  );
  await reader.cancel();
});

test("push subscriptions and password reset reject anonymous or invalid requests", async () => {
  const anonymousPush = await jsonRequest("/api/push/subscriptions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subscription: {} }),
  });
  assert.equal(anonymousPush.response.status, 401);

  const invalidReset = await jsonRequest("/api/auth/password-reset/confirm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: "invalid", password: "NewPassword123!" }),
  });
  assert.equal(invalidReset.response.status, 400);
});

test("optional delivery endpoints report unconfigured services explicitly", async () => {
  const pushKey = await jsonRequest("/api/push/vapid-public-key");
  assert.equal(pushKey.response.status, 503);

  const reset = await jsonRequest("/api/auth/password-reset/request", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      role: "student",
      email: "unknown.account@invalid.example",
    }),
  });
  assert.equal(reset.response.status, 503);
  assert.doesNotMatch(JSON.stringify(reset.body), /unknown\.account/i);
});

test("students cannot read another student's attendance or notifications", async () => {
  const foreignStudentId = `${student.student_id}-not-owned`;

  for (const route of [
    `/api/attendance/${encodeURIComponent(foreignStudentId)}`,
    `/api/notifications/student/${encodeURIComponent(foreignStudentId)}`,
  ]) {
    const { response } = await jsonRequest(route, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    assert.equal(response.status, 403, `${route} should enforce ownership`);
  }
});

test("student can read their own attendance and complaint history", async () => {
  const headers = { Authorization: `Bearer ${studentToken}` };

  const attendance = await jsonRequest(
    `/api/attendance/${encodeURIComponent(student.student_id)}`,
    { headers }
  );
  assert.equal(attendance.response.status, 200);
  assert.ok(Array.isArray(attendance.body.attendance));

  const complaints = await jsonRequest(
    `/api/complaints/student/${encodeURIComponent(student.student_id)}`,
    { headers }
  );
  assert.equal(complaints.response.status, 200);
  assert.ok(Array.isArray(complaints.body.complaints));

  const foreignComplaints = await jsonRequest(
    `/api/complaints/student/${encodeURIComponent(`${student.student_id}-not-owned`)}`,
    { headers }
  );
  assert.equal(foreignComplaints.response.status, 403);
});

test("student task list is authenticated and limited to their own records", async () => {
  const ownPath = `/api/tasks/student/${encodeURIComponent(student.student_id)}`;
  const anonymous = await jsonRequest(ownPath);
  assert.equal(anonymous.response.status, 401);

  const ownTasks = await jsonRequest(ownPath, {
    headers: { Authorization: `Bearer ${studentToken}` },
  });
  assert.equal(ownTasks.response.status, 200);
  assert.ok(Array.isArray(ownTasks.body));

  const foreignTasks = await jsonRequest(
    `/api/tasks/student/${encodeURIComponent(`${student.student_id}-not-owned`)}`,
    { headers: { Authorization: `Bearer ${studentToken}` } }
  );
  assert.equal(foreignTasks.response.status, 403);
});

test("student can read their own evaluations", async () => {
  const ownPath = `/api/evaluations/student/${encodeURIComponent(student.student_id)}`;
  const anonymous = await jsonRequest(ownPath);
  assert.equal(anonymous.response.status, 401);

  const { response, body } = await jsonRequest(
    ownPath,
    { headers: { Authorization: `Bearer ${studentToken}` } }
  );

  assert.equal(response.status, 200);
  assert.ok(Array.isArray(body.evaluations));

  const foreign = await jsonRequest(
    `/api/evaluations/student/${encodeURIComponent(`${student.student_id}-not-owned`)}`,
    { headers: { Authorization: `Bearer ${studentToken}` } }
  );
  assert.equal(foreign.response.status, 403);
});

test("student evaluation submission rejects spoofed identities and invalid ratings", async () => {
  const headers = {
    Authorization: `Bearer ${studentToken}`,
    "Content-Type": "application/json",
  };

  const anonymous = await jsonRequest("/api/evaluations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      student_id: student.student_id,
      rating: 5,
    }),
  });
  assert.equal(anonymous.response.status, 401);

  const spoofedStudent = await jsonRequest("/api/evaluations", {
    method: "POST",
    headers,
    body: JSON.stringify({
      student_id: `${student.student_id}-not-owned`,
      rating: 5,
    }),
  });
  assert.equal(spoofedStudent.response.status, 403);

  const invalidRating = await jsonRequest("/api/evaluations", {
    method: "POST",
    headers,
    body: JSON.stringify({
      student_id: student.student_id,
      rating: 6,
    }),
  });
  assert.equal(invalidRating.response.status, 400);
});

test("coordinator complaint oversight requires a coordinator token", async () => {
  const anonymous = await jsonRequest("/api/coordinator/complaints");
  assert.equal(anonymous.response.status, 401);

  const studentAccess = await jsonRequest("/api/coordinator/complaints", {
    headers: { Authorization: `Bearer ${studentToken}` },
  });
  assert.equal(studentAccess.response.status, 403);

  const coordinatorAccess = await jsonRequest("/api/coordinator/complaints", {
    headers: { Authorization: `Bearer ${coordinatorToken}` },
  });
  assert.equal(coordinatorAccess.response.status, 200);
  assert.ok(Array.isArray(coordinatorAccess.body.complaints));
});

test("coordinator record search is role-protected and returns bounded safe results", async () => {
  const anonymous = await jsonRequest(
    `/api/coordinator/search?q=${encodeURIComponent(student.student_id)}`
  );
  assert.equal(anonymous.response.status, 401);

  const studentAccess = await jsonRequest(
    `/api/coordinator/search?q=${encodeURIComponent(student.student_id)}`,
    { headers: authHeaders(studentToken) }
  );
  assert.equal(studentAccess.response.status, 403);

  const shortQuery = await jsonRequest("/api/coordinator/search?q=a", {
    headers: authHeaders(coordinatorToken),
  });
  assert.equal(shortQuery.response.status, 200);
  assert.deepEqual(shortQuery.body.results, []);

  const longQuery = await jsonRequest(
    `/api/coordinator/search?q=${"x".repeat(101)}`,
    { headers: authHeaders(coordinatorToken) }
  );
  assert.equal(longQuery.response.status, 400);

  const matchingStudent = await jsonRequest(
    `/api/coordinator/search?q=${encodeURIComponent(student.student_id)}`,
    { headers: authHeaders(coordinatorToken) }
  );
  assert.equal(matchingStudent.response.status, 200);
  assert.ok(
    matchingStudent.body.results.some(
      (result) =>
        result.type === "student" &&
        result.detail.includes(student.student_id)
    )
  );
  assert.ok(
    matchingStudent.body.results.every(
      (result) => !Object.hasOwn(result, "password")
    )
  );

  const complaintSearch = await jsonRequest(
    `/api/coordinator/complaints?q=${encodeURIComponent(student.student_id)}`,
    { headers: authHeaders(coordinatorToken) }
  );
  assert.equal(complaintSearch.response.status, 200);
  assert.ok(Array.isArray(complaintSearch.body.complaints));
});

test("role-specific task and complaint actions reject the wrong role", async () => {
  const headers = {
    Authorization: `Bearer ${studentToken}`,
    "Content-Type": "application/json",
  };

  const supervisorTaskQueue = await jsonRequest(
    `/api/tasks/supervisor/${encodeURIComponent(`${student.student_id}-not-a-supervisor`)}`,
    { headers }
  );
  assert.equal(supervisorTaskQueue.response.status, 403);

  const assignTask = await jsonRequest("/api/tasks", {
    method: "POST",
    headers,
    body: JSON.stringify({
      student_id: student.student_id,
      title: "Must not be created",
      due_date: "2099-01-01",
    }),
  });
  assert.equal(assignTask.response.status, 403);

  const fileSupervisorComplaint = await jsonRequest(
    "/api/complaints/supervisor",
    {
      method: "POST",
      headers,
      body: JSON.stringify({ description: "Must not be created" }),
    }
  );
  assert.equal(fileSupervisorComplaint.response.status, 403);
});

test("uploaded files are not accessible through public static paths", async () => {
  const filename = `${Date.now()}-123456789.png`;
  const response = await fetch(new URL(`/uploads/${filename}`, apiBaseUrl));
  assert.equal(response.status, 404);
});

test("protected upload endpoint requires authentication and hides unknown files", async () => {
  const filename = `${Date.now()}-123456789.png`;
  const anonymous = await jsonRequest(`/api/uploads/${filename}`);
  assert.equal(anonymous.response.status, 401);

  const unknownFile = await jsonRequest(`/api/uploads/${filename}`, {
    headers: { Authorization: `Bearer ${studentToken}` },
  });
  assert.equal(unknownFile.response.status, 404);
});

test("attendance time-in requires a photo", async () => {
  const form = new FormData();
  form.set("student_id", student.student_id);

  const response = await fetch(new URL("/api/attendance", apiBaseUrl), {
    method: "POST",
    headers: { Authorization: `Bearer ${studentToken}` },
    body: form,
  });
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.match(body.message, /photo is required/i);
});

test("coordinator analytics is protected and returns report sections", async () => {
  const anonymous = await jsonRequest("/api/coordinator/analytics");
  assert.equal(anonymous.response.status, 401);

  const { response, body } = await jsonRequest("/api/coordinator/analytics", {
    headers: { Authorization: `Bearer ${coordinatorToken}` },
  });
  assert.equal(response.status, 200);
  assert.ok(Array.isArray(body.studentsByCompany));
  assert.ok(Array.isArray(body.complaintsByCategory));
  assert.ok(Array.isArray(body.taskFunnel));
  assert.ok(Array.isArray(body.attendanceTrend));
  assert.ok(Array.isArray(body.evaluationSummary));
});

test("coordinator profile is self-scoped and excludes credentials", async () => {
  const profile = await jsonRequest(
    `/api/coordinators/${encodeURIComponent(coordinator.coordinator_id)}/profile`,
    { headers: { Authorization: `Bearer ${coordinatorToken}` } }
  );
  assert.equal(profile.response.status, 200);
  assert.equal(profile.body.coordinator.coordinator_id, coordinator.coordinator_id);
  assert.equal(Object.hasOwn(profile.body.coordinator, "password"), false);

  const foreign = await jsonRequest(
    `/api/coordinators/${encodeURIComponent(`${coordinator.coordinator_id}-other`)}/profile`,
    { headers: { Authorization: `Bearer ${coordinatorToken}` } }
  );
  assert.equal(foreign.response.status, 403);
});

test("coordinator profile and password endpoints validate changes safely", async () => {
  const headers = {
    Authorization: `Bearer ${coordinatorToken}`,
    "Content-Type": "application/json",
  };
  const profileUpdate = await jsonRequest(
    `/api/coordinators/${encodeURIComponent(coordinator.coordinator_id)}/profile`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({ name: " ", email: "not-an-email" }),
    }
  );
  assert.equal(profileUpdate.response.status, 400);

  const wrongCurrentPassword = await jsonRequest(
    `/api/coordinators/${encodeURIComponent(coordinator.coordinator_id)}/password`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({
        current_password: "definitely-not-the-current-password",
        new_password: "TemporaryTestPassword123!",
      }),
    }
  );
  assert.equal(wrongCurrentPassword.response.status, 401);

  const shortPassword = await jsonRequest(
    `/api/coordinators/${encodeURIComponent(coordinator.coordinator_id)}/password`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({
        current_password: "placeholder",
        new_password: "short",
      }),
    }
  );
  assert.equal(shortPassword.response.status, 400);

  const foreignPassword = await jsonRequest(
    `/api/coordinators/${encodeURIComponent(`${coordinator.coordinator_id}-other`)}/password`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({
        current_password: "placeholder",
        new_password: "TemporaryTestPassword123!",
      }),
    }
  );
  assert.equal(foreignPassword.response.status, 403);
});

/*
 * Tests for the paper-alignment fixes (migration 006 and related routes).
 * Like the tests above, these avoid changing shared demo records: they use
 * validation failures, read-only checks, and a throwaway login identifier.
 */

test("OJT requirements are readable by students but only coordinators can change them", async () => {
  const list = await jsonRequest("/api/ojt-requirements", {
    headers: authHeaders(studentToken),
  });
  assert.equal(list.response.status, 200);
  assert.ok(Array.isArray(list.body.requirements));
  assert.ok(list.body.requirements.length > 0, "seeded requirements should exist");
  assert.ok(list.body.requirements.every((item) => item.is_active === true));

  const studentCreate = await jsonRequest("/api/coordinator/requirements", {
    method: "POST",
    headers: { ...authHeaders(studentToken), "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Should Not Exist" }),
  });
  assert.equal(studentCreate.response.status, 403);

  const blank = await jsonRequest("/api/coordinator/requirements", {
    method: "POST",
    headers: { ...authHeaders(coordinatorToken), "Content-Type": "application/json" },
    body: JSON.stringify({ name: "   " }),
  });
  assert.equal(blank.response.status, 400);
});

test("coordinator schedule management validates input and is coordinator-only", async () => {
  const path = `/api/coordinator/students/${encodeURIComponent(student.student_id)}/schedule`;

  const asStudent = await jsonRequest(path, {
    method: "PUT",
    headers: { ...authHeaders(studentToken), "Content-Type": "application/json" },
    body: JSON.stringify({ schedule: [] }),
  });
  assert.equal(asStudent.response.status, 403);

  const reversed = await jsonRequest(path, {
    method: "PUT",
    headers: { ...authHeaders(coordinatorToken), "Content-Type": "application/json" },
    body: JSON.stringify({
      schedule: [{ day: "Monday", start_time: "17:00", end_time: "08:00" }],
    }),
  });
  assert.equal(reversed.response.status, 400);

  const duplicate = await jsonRequest(path, {
    method: "PUT",
    headers: { ...authHeaders(coordinatorToken), "Content-Type": "application/json" },
    body: JSON.stringify({
      schedule: [
        { day: "Monday", start_time: "08:00", end_time: "12:00" },
        { day: "Monday", start_time: "13:00", end_time: "17:00" },
      ],
    }),
  });
  assert.equal(duplicate.response.status, 400);

  const unknown = await jsonRequest(
    "/api/coordinator/students/NO-SUCH-STUDENT/schedule",
    {
      method: "PUT",
      headers: { ...authHeaders(coordinatorToken), "Content-Type": "application/json" },
      body: JSON.stringify({ schedule: [] }),
    }
  );
  assert.equal(unknown.response.status, 404);

  const read = await jsonRequest(path, { headers: authHeaders(coordinatorToken) });
  assert.equal(read.response.status, 200);
  assert.ok(Array.isArray(read.body.schedule));
});

test("monitoring hours match the student's own verified attendance (no join inflation)", async () => {
  const [monitoring, attendance] = await Promise.all([
    jsonRequest("/api/coordinator/monitoring", {
      headers: authHeaders(coordinatorToken),
    }),
    jsonRequest(`/api/attendance/${encodeURIComponent(student.student_id)}`, {
      headers: authHeaders(studentToken),
    }),
  ]);
  assert.equal(monitoring.response.status, 200);
  assert.equal(attendance.response.status, 200);

  const logs = attendance.body.attendance || attendance.body.logs || attendance.body;
  assert.ok(Array.isArray(logs), "attendance endpoint should return a list");
  const verifiedHours = logs
    .filter((log) => log.status === "Verified")
    .reduce((sum, log) => sum + Number(log.hours || 0), 0);
  const pendingLogs = logs.filter((log) => log.status === "Pending").length;

  const row = monitoring.body.students.find(
    (item) => item.student_id === student.student_id
  );
  assert.ok(row, "demo student should appear in monitoring");
  assert.equal(row.hours_rendered, Math.round(verifiedHours * 100) / 100);
  assert.equal(row.pending_logs, pendingLogs);
  for (const key of [
    "rejected_logs",
    "missing_timeout_logs",
    "stale_pending_logs",
    "overdue_tasks",
  ]) {
    assert.equal(typeof row[key], "number", `${key} should be reported`);
  }
});

test("flagged discrepancy list is coordinator-only and explains each flag", async () => {
  const anonymous = await jsonRequest("/api/coordinator/discrepancies");
  assert.equal(anonymous.response.status, 401);

  const asStudent = await jsonRequest("/api/coordinator/discrepancies", {
    headers: authHeaders(studentToken),
  });
  assert.equal(asStudent.response.status, 403);

  const result = await jsonRequest("/api/coordinator/discrepancies", {
    headers: authHeaders(coordinatorToken),
  });
  assert.equal(result.response.status, 200);
  assert.ok(Array.isArray(result.body.discrepancies));
  for (const item of result.body.discrepancies) {
    assert.ok(Array.isArray(item.reasons) && item.reasons.length > 0);
  }
});

test("coordinator evaluations and student edits reject unknown references", async () => {
  const evaluation = await jsonRequest("/api/evaluations", {
    method: "POST",
    headers: { ...authHeaders(coordinatorToken), "Content-Type": "application/json" },
    body: JSON.stringify({ student_id: "NO-SUCH-STUDENT", rating: 4 }),
  });
  assert.equal(evaluation.response.status, 404);

  const edit = await jsonRequest(
    `/api/coordinator/students/${encodeURIComponent(student.student_id)}`,
    {
      method: "PUT",
      headers: { ...authHeaders(coordinatorToken), "Content-Type": "application/json" },
      body: JSON.stringify({ supervisor_id: "NO-SUCH-SUPERVISOR" }),
    }
  );
  assert.equal(edit.response.status, 400);
});

test("repeated failed logins are locked out", async () => {
  const email = `throttle-${Date.now()}-${Math.random().toString(16).slice(2)}@internet.test`;
  const statuses = [];
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const { response } = await jsonRequest("/api/login/student", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "wrong-password" }),
    });
    statuses.push(response.status);
    // Failures are recorded after the response is sent.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(statuses.slice(0, 5), [401, 401, 401, 401, 401]);
  assert.equal(statuses[5], 429);
});

/*
|--------------------------------------------------------------------------
| Pre-deployment fixes (CHANGES.md section 13)
|--------------------------------------------------------------------------
|
| These tests do not create or change records: they use validation paths
| and record ids that do not exist.
|
*/

const supervisorEmail =
  process.env.SUPERVISOR_DEMO_EMAIL || "supervisor.demo@internet.test";
const supervisorPassword =
  process.env.SUPERVISOR_DEMO_PASSWORD || "SupervisorDemo123!";
let supervisorLogin;

async function supervisorSession() {
  supervisorLogin ??= await login("supervisor", supervisorEmail, supervisorPassword);
  return supervisorLogin;
}

// The final evaluation form is shared by every campus: only a coordinator with a system grant (or
// the Director) revises it (Plan B Task 9). The demo coordinator holds one campus, so the tests that
// save the form sign in as this one, which holds nothing else.
let systemCoordinatorLogin;
async function systemCoordinatorToken() {
  if (systemCoordinatorLogin) return systemCoordinatorLogin.token;
  const pool = localTestPool();
  const id = "B-FX-API-SYSCOORD";
  const email = "b-fx-api-syscoord@internet.test";
  try {
    await pool.query(
      `INSERT INTO coordinators (coordinator_id, email, password, name, is_active, must_change_password)
       VALUES ($1, $2, $3, 'B-FX-API system coordinator', TRUE, FALSE) ON CONFLICT (coordinator_id) DO NOTHING`,
      [id, email, await require("bcryptjs").hash("BFxApiSystem123!", 4)]
    );
    await pool.query(
      `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
       SELECT 'faculty', $1, 'coordinator', 'system', NULL, 'B-FX api test', 'test fixture'
       WHERE NOT EXISTS (SELECT 1 FROM role_grants WHERE account_kind = 'faculty' AND account_id = $1 AND role = 'coordinator' AND scope_kind = 'system' AND revoked_at IS NULL)`,
      [id]
    );
  } finally {
    await pool.end();
  }
  systemCoordinatorLogin = await login("coordinator", email, "BFxApiSystem123!");
  return systemCoordinatorLogin.token;
}

function jsonBody(token, method, payload) {
  return {
    method,
    headers: { ...authHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  };
}

test("health check is public and security headers are set", async () => {
  const { response, body } = await jsonRequest("/api/health");
  assert.equal(response.status, 200);
  assert.equal(body.status, "ok");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-powered-by"), null);
});

test("only an invalid login is marked SESSION_INVALID", async () => {
  const badToken = await jsonRequest(
    `/api/tasks/student/${encodeURIComponent(student.student_id)}`,
    { headers: authHeaders("not-a-real-token") }
  );
  assert.equal(badToken.response.status, 401);
  assert.equal(badToken.body.code, "SESSION_INVALID");

  const badCoordinatorToken = await jsonRequest("/api/coordinator/students", {
    headers: authHeaders("not-a-real-token"),
  });
  assert.equal(badCoordinatorToken.response.status, 401);
  assert.equal(badCoordinatorToken.body.code, "SESSION_INVALID");

  // A valid login used on another role's route must not sign the user out.
  const wrongRole = await jsonRequest("/api/coordinator/students", {
    headers: authHeaders(studentToken),
  });
  assert.equal(wrongRole.response.status, 403);
  assert.equal(wrongRole.body.code, undefined);

  const wrongCurrentPassword = await jsonRequest(
    `/api/students/${encodeURIComponent(student.student_id)}/password`,
    jsonBody(studentToken, "PUT", {
      current_password: "definitely-not-the-current-password",
      new_password: "TemporaryTestPassword123",
    })
  );
  assert.equal(wrongCurrentPassword.response.status, 401);
  assert.equal(wrongCurrentPassword.body.code, undefined);
});

test("password policy applies to account creation and password change", async () => {
  const weakPasswords = ["1", "alllowercase123", "NoDigitsHereAtAll", "Short1Aa"];
  for (const password of weakPasswords) {
    const created = await jsonRequest(
      "/api/coordinator/students",
      jsonBody(coordinatorToken, "POST", {
        student_id: `POLICY-TEST-${Date.now()}`,
        email: `policy-${Date.now()}@internet.test`,
        password,
        name: "Policy Test",
      })
    );
    assert.equal(created.response.status, 400, `"${password}" should be refused`);
  }

  const weakSupervisor = await jsonRequest(
    "/api/coordinator/supervisors",
    jsonBody(coordinatorToken, "POST", {
      supervisor_id: `POLICY-TEST-${Date.now()}`,
      email: `policy-sup-${Date.now()}@internet.test`,
      password: "weak",
      name: "Policy Test",
    })
  );
  assert.equal(weakSupervisor.response.status, 400);

  const passwordPath = `/api/students/${encodeURIComponent(student.student_id)}/password`;
  const weakChange = await jsonRequest(
    passwordPath,
    jsonBody(studentToken, "PUT", {
      current_password: studentPassword,
      new_password: "short",
    })
  );
  assert.equal(weakChange.response.status, 400);

  const sameAsCurrent = await jsonRequest(
    passwordPath,
    jsonBody(studentToken, "PUT", {
      current_password: studentPassword,
      new_password: studentPassword,
    })
  );
  assert.equal(sameAsCurrent.response.status, 400);

  const nonText = await jsonRequest(
    passwordPath,
    jsonBody(studentToken, "PUT", {
      current_password: studentPassword,
      new_password: { value: "NotAString12345" },
    })
  );
  assert.equal(nonText.response.status, 400);

  // None of the refused changes ended the session or changed the password.
  const stillValid = await jsonRequest(
    `/api/tasks/student/${encodeURIComponent(student.student_id)}`,
    { headers: authHeaders(studentToken) }
  );
  assert.equal(stillValid.response.status, 200);
});

test("local logins are not forced to change password", async () => {
  // Enforcement is production-only; the demo flow must stay usable.
  const result = await jsonRequest("/api/login/coordinator", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: coordinatorEmail, password: coordinatorPassword }),
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.must_change_password, false);
  assert.equal(Object.hasOwn(result.body.coordinator, "password"), false);
});

test("complaint resolution validates input and no longer fails on the update", async (t) => {
  // The update query used to fail for every request (HTTP 500). With an id
  // that does not exist it must now run and report "not found".
  for (const status of ["In Review", "Resolved", "Dismissed"]) {
    const result = await jsonRequest(
      "/api/coordinator/complaints/0/resolve",
      jsonBody(coordinatorToken, "PATCH", { status, resolution_notes: "test" })
    );
    assert.equal(result.response.status, 404, `${status} should reach the database`);
  }
  // A concern that does not exist is not found whatever the body says, in the
  // words a concern outside the coordinator's scope gets (idor.test.cjs).
  const missingConcern = await jsonRequest(
    "/api/coordinator/complaints/0/resolve",
    jsonBody(coordinatorToken, "PATCH", { status: "Bogus" })
  );
  assert.equal(missingConcern.response.status, 404);
  assert.deepEqual(missingConcern.body, { message: "Concern not found." });

  const wrongRole = await jsonRequest(
    "/api/coordinator/complaints/0/resolve",
    jsonBody(studentToken, "PATCH", { status: "Resolved" })
  );
  assert.equal(wrongRole.response.status, 403);

  // An invalid status, on a real concern the coordinator can reach.
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const concern = (await pool.query(
    `INSERT INTO complaints (student_id, report_type, category, description) VALUES ($1, 'student', 'Conduct', 'Resolution validation test.') RETURNING id`,
    [student.student_id]
  )).rows[0].id;
  try {
    const invalidStatus = await jsonRequest(
      `/api/coordinator/complaints/${concern}/resolve`,
      jsonBody(coordinatorToken, "PATCH", { status: "Bogus" })
    );
    assert.equal(invalidStatus.response.status, 400);
  } finally {
    await pool.query(`DELETE FROM complaints WHERE id = $1`, [concern]);
    await pool.end();
  }
});

test("attendance review requires a reason to reject", async () => {
  const supervisor = await supervisorSession();

  const noReason = await jsonRequest(
    "/api/attendance/0/status",
    jsonBody(supervisor.token, "PATCH", { status: "Rejected" })
  );
  assert.equal(noReason.response.status, 400);

  const blankReason = await jsonRequest(
    "/api/attendance/0/status",
    jsonBody(supervisor.token, "PATCH", { status: "Rejected", reason: "   " })
  );
  assert.equal(blankReason.response.status, 400);

  const unknownLog = await jsonRequest(
    "/api/attendance/0/status",
    jsonBody(supervisor.token, "PATCH", { status: "Verified" })
  );
  assert.equal(unknownLog.response.status, 404);

  const studentAttempt = await jsonRequest(
    "/api/attendance/0/status",
    jsonBody(studentToken, "PATCH", { status: "Verified" })
  );
  assert.equal(studentAttempt.response.status, 403);
});

test("task due dates must be valid and not in the past", async () => {
  const supervisor = await supervisorSession();
  const assign = (due_date) =>
    jsonRequest(
      "/api/tasks",
      jsonBody(supervisor.token, "POST", {
        student_id: student.student_id,
        title: "Due date validation",
        due_date,
      })
    );

  for (const dueDate of ["2020-01-01", "next friday", "2026-13-45"]) {
    const result = await assign(dueDate);
    assert.equal(result.response.status, 400, `${dueDate} should be refused`);
  }
});

test("notification read-all is authenticated and scoped to the caller", async () => {
  const anonymous = await jsonRequest("/api/notifications/read-all", {
    method: "PUT",
  });
  assert.equal(anonymous.response.status, 401);

  const supervisor = await supervisorSession();
  const supervisorId = supervisor.supervisor.supervisor_id;

  const foreignList = await jsonRequest(
    `/api/notifications/supervisor/${encodeURIComponent(supervisorId)}`,
    { headers: authHeaders(coordinatorToken) }
  );
  assert.equal(foreignList.response.status, 403);

  const ownList = await jsonRequest(
    `/api/notifications/supervisor/${encodeURIComponent(supervisorId)}`,
    { headers: authHeaders(supervisor.token) }
  );
  assert.equal(ownList.response.status, 200);
  assert.ok(Array.isArray(ownList.body.notifications));
  assert.ok(ownList.body.notifications.length <= 100);

  const foreignRead = await jsonRequest("/api/notifications/0/read", {
    method: "PUT",
    headers: authHeaders(supervisor.token),
  });
  assert.equal(foreignRead.response.status, 404);
});

test("coordinator document oversight is read-only and coordinator-only", async () => {
  const supervisor = await supervisorSession();
  for (const token of [studentToken, supervisor.token]) {
    const denied = await jsonRequest("/api/coordinator/documents", {
      headers: authHeaders(token),
    });
    assert.equal(denied.response.status, 403);
  }

  const { response, body } = await jsonRequest("/api/coordinator/documents", {
    headers: authHeaders(coordinatorToken),
  });
  assert.equal(response.status, 200);
  assert.ok(Array.isArray(body.requirements));
  assert.ok(Array.isArray(body.documents));
  assert.ok(Array.isArray(body.students));
  assert.equal(JSON.stringify(body).includes("file_path"), false);
  // Counted over what is asked of each student: since migration 078 seeds
  // items for one sex or some programs, that can be fewer than every requirement.
  for (const row of body.students) {
    assert.equal(
      row.approved + row.missing.length,
      row.required,
      `${row.student_id}: approved + missing should equal the requirements asked of them`
    );
    assert.ok(row.required <= body.requirements.length, `${row.student_id}: asked no more than every requirement`);
  }

  // The coordinator may review only for a student with no active supervisor,
  // so there is nothing here for them to decide; a student never may.
  const review = await jsonRequest(
    "/api/documents/999999999/review",
    jsonBody(coordinatorToken, "PATCH", { status: "Approved" })
  );
  assert.equal(review.response.status, 404);

  const studentReview = await jsonRequest(
    "/api/documents/999999999/review",
    jsonBody(studentToken, "PATCH", { status: "Approved" })
  );
  assert.equal(studentReview.response.status, 403);

  const unknownFile = await jsonRequest("/api/documents/999999999/file", {
    headers: authHeaders(coordinatorToken),
  });
  assert.equal(unknownFile.response.status, 404);
});

test("editing a student without a supervisor field keeps the supervisor", async () => {
  const before = await jsonRequest(
    `/api/student/${encodeURIComponent(student.student_id)}`,
    { headers: authHeaders(coordinatorToken) }
  );
  assert.equal(before.response.status, 200);

  const edit = await jsonRequest(
    `/api/coordinator/students/${encodeURIComponent(student.student_id)}`,
    jsonBody(coordinatorToken, "PUT", {})
  );
  assert.equal(edit.response.status, 200);
  assert.equal(edit.body.student.supervisor_id, student.supervisor_id);
  assert.ok(edit.body.student.supervisor_id, "demo student should have a supervisor");
});

test("a missed time-out needs a valid time and a reason, and is student-only", async () => {
  const supervisor = await supervisorSession();
  const lateTimeOut = (token, body) =>
    jsonRequest(
      "/api/attendance/0/late-time-out",
      jsonBody(token, "PUT", body)
    );

  const noTime = await lateTimeOut(studentToken, { reason: "Phone battery died." });
  assert.equal(noTime.response.status, 400);

  const noReason = await lateTimeOut(studentToken, {
    time_out: new Date().toISOString(),
    reason: "  ",
  });
  assert.equal(noReason.response.status, 400);

  const unknownLog = await lateTimeOut(studentToken, {
    time_out: new Date().toISOString(),
    reason: "Phone battery died.",
  });
  assert.equal(unknownLog.response.status, 404);

  const wrongRole = await lateTimeOut(supervisor.token, {
    time_out: new Date().toISOString(),
    reason: "Phone battery died.",
  });
  assert.equal(wrongRole.response.status, 403);
});

test("asking for another attendance review needs an explanation and is student-only", async () => {
  const supervisor = await supervisorSession();
  const resubmit = (token, explanation) => {
    const form = new FormData();
    if (explanation !== undefined) form.append("explanation", explanation);
    return jsonRequest("/api/attendance/0/resubmit", {
      method: "POST",
      headers: authHeaders(token),
      body: form,
    });
  };

  const noExplanation = await resubmit(studentToken, " ");
  assert.equal(noExplanation.response.status, 400);

  const unknownLog = await resubmit(studentToken, "The photo shows my workstation.");
  assert.equal(unknownLog.response.status, 404);

  const wrongRole = await resubmit(supervisor.token, "The photo shows my workstation.");
  assert.equal(wrongRole.response.status, 403);
});

test("an attendance decision can be withdrawn only by a reviewer", async () => {
  const supervisor = await supervisorSession();

  const unknownLog = await jsonRequest(
    "/api/attendance/0/status",
    jsonBody(supervisor.token, "PATCH", { status: "Pending" })
  );
  assert.equal(unknownLog.response.status, 404);

  const unknownStatus = await jsonRequest(
    "/api/attendance/0/status",
    jsonBody(supervisor.token, "PATCH", { status: "Approved" })
  );
  assert.equal(unknownStatus.response.status, 400);

  const studentAttempt = await jsonRequest(
    "/api/attendance/0/status",
    jsonBody(studentToken, "PATCH", { status: "Pending" })
  );
  assert.equal(studentAttempt.response.status, 403);
});

test("absences are validated, self-scoped and reviewed only by staff", async () => {
  const supervisor = await supervisorSession();

  const noReason = await jsonRequest(
    "/api/absences",
    jsonBody(studentToken, "POST", { date: "2026-01-01", reason: "" })
  );
  assert.equal(noReason.response.status, 400);

  const badDate = await jsonRequest(
    "/api/absences",
    jsonBody(studentToken, "POST", { date: "yesterday", reason: "I had a fever." })
  );
  assert.equal(badDate.response.status, 400);

  const tooOld = await jsonRequest(
    "/api/absences",
    jsonBody(studentToken, "POST", { date: "2020-01-01", reason: "I had a fever." })
  );
  assert.equal(tooOld.response.status, 400);

  const wrongRole = await jsonRequest(
    "/api/absences",
    jsonBody(supervisor.token, "POST", { date: "2026-01-01", reason: "I had a fever." })
  );
  assert.equal(wrongRole.response.status, 403);

  const own = await jsonRequest(`/api/absences/student/${student.student_id}`, {
    headers: authHeaders(studentToken),
  });
  assert.equal(own.response.status, 200);
  assert.ok(Array.isArray(own.body.absences));

  const other = await jsonRequest("/api/absences/student/someone-else", {
    headers: authHeaders(studentToken),
  });
  assert.equal(other.response.status, 403);

  const studentReview = await jsonRequest(
    "/api/absences/0/review",
    jsonBody(studentToken, "PATCH", { status: "Excused" })
  );
  assert.equal(studentReview.response.status, 403);

  const noNote = await jsonRequest(
    "/api/absences/0/review",
    jsonBody(supervisor.token, "PATCH", { status: "Unexcused" })
  );
  assert.equal(noNote.response.status, 400);

  const unknown = await jsonRequest(
    "/api/absences/0/review",
    jsonBody(supervisor.token, "PATCH", { status: "Excused" })
  );
  assert.equal(unknown.response.status, 404);

  const coordinatorList = await jsonRequest("/api/coordinator/absences", {
    headers: authHeaders(coordinatorToken),
  });
  assert.equal(coordinatorList.response.status, 200);
  assert.ok(Array.isArray(coordinatorList.body.absences));

  const studentList = await jsonRequest("/api/coordinator/absences", {
    headers: authHeaders(studentToken),
  });
  assert.equal(studentList.response.status, 403);
});

test("only the supervisor can edit or cancel a task, with valid details", async () => {
  const supervisor = await supervisorSession();
  const valid = { title: "Inventory sheet", priority: "High", due_date: "2099-01-01" };

  const studentEdit = await jsonRequest("/api/tasks/0", jsonBody(studentToken, "PUT", valid));
  assert.equal(studentEdit.response.status, 403);

  const badPriority = await jsonRequest(
    "/api/tasks/0",
    jsonBody(supervisor.token, "PUT", { ...valid, priority: "Urgent" })
  );
  assert.equal(badPriority.response.status, 400);

  const pastDue = await jsonRequest(
    "/api/tasks/0",
    jsonBody(supervisor.token, "PUT", { ...valid, due_date: "2020-01-01" })
  );
  assert.equal(pastDue.response.status, 400);

  const unknown = await jsonRequest("/api/tasks/0", jsonBody(supervisor.token, "PUT", valid));
  assert.equal(unknown.response.status, 404);

  const notANumber = await jsonRequest("/api/tasks/abc", {
    method: "DELETE",
    headers: authHeaders(supervisor.token),
  });
  assert.equal(notANumber.response.status, 404);

  const studentCancel = await jsonRequest("/api/tasks/0", {
    method: "DELETE",
    headers: authHeaders(studentToken),
  });
  assert.equal(studentCancel.response.status, 403);
});

test("bulk import, announcements and password resets are coordinator-only and validated", async () => {
  const supervisor = await supervisorSession();

  const emptyImport = await jsonRequest(
    "/api/coordinator/students/import",
    jsonBody(coordinatorToken, "POST", { students: [] })
  );
  assert.equal(emptyImport.response.status, 400);

  const badRows = await jsonRequest(
    "/api/coordinator/students/import",
    jsonBody(coordinatorToken, "POST", {
      students: [
        { student_id: "", name: "No Id", email: "no.id@example.com" },
        { student_id: "T-1", name: "Bad Email", email: "not-an-email" },
        { student_id: "T-2", name: "Bad Supervisor", email: "t2@example.com", supervisor_id: "nobody" },
      ],
    })
  );
  assert.equal(badRows.response.status, 400);
  assert.equal(badRows.body.created, 0);
  assert.equal(badRows.body.results.length, 3);
  assert.ok(badRows.body.results.every((row) => row.status === "error" && !row.password));

  const supervisorImport = await jsonRequest(
    "/api/coordinator/students/import",
    jsonBody(supervisor.token, "POST", { students: [{}] })
  );
  assert.equal(supervisorImport.response.status, 403);

  const badAudience = await jsonRequest(
    "/api/coordinator/announcements",
    jsonBody(coordinatorToken, "POST", {
      title: "Orientation",
      message: "Orientation is on Monday.",
      audience: "parents",
    })
  );
  assert.equal(badAudience.response.status, 400);

  const studentAnnouncement = await jsonRequest(
    "/api/coordinator/announcements",
    jsonBody(studentToken, "POST", {
      title: "Orientation",
      message: "Orientation is on Monday.",
      audience: "everyone",
    })
  );
  assert.equal(studentAnnouncement.response.status, 403);

  const history = await jsonRequest("/api/coordinator/announcements", {
    headers: authHeaders(coordinatorToken),
  });
  assert.equal(history.response.status, 200);
  assert.ok(Array.isArray(history.body.announcements));

  const weakReset = await jsonRequest(
    `/api/coordinator/students/${student.student_id}/reset-password`,
    jsonBody(coordinatorToken, "POST", { password: "short" })
  );
  assert.equal(weakReset.response.status, 400);

  const unknownReset = await jsonRequest(
    "/api/coordinator/students/no-such-student/reset-password",
    jsonBody(coordinatorToken, "POST", { delivery: "print" })
  );
  assert.equal(unknownReset.response.status, 404);

  const supervisorReset = await jsonRequest(
    `/api/coordinator/students/${student.student_id}/reset-password`,
    jsonBody(supervisor.token, "POST", { delivery: "print" })
  );
  assert.equal(supervisorReset.response.status, 403);
});

test("a complaint conversation is hidden from people outside it", async (t) => {
  const supervisor = await supervisorSession();

  const anonymous = await jsonRequest("/api/complaints/1/messages");
  assert.equal(anonymous.response.status, 401);

  const unknown = await jsonRequest("/api/complaints/0/messages", {
    headers: authHeaders(coordinatorToken),
  });
  assert.equal(unknown.response.status, 404);

  // A reply to a concern that does not exist is not found whatever it says,
  // in the words a concern outside the coordinator's scope gets (idor.test.cjs).
  const missingReply = await jsonRequest(
    "/api/complaints/0/messages",
    jsonBody(coordinatorToken, "POST", { message: "" })
  );
  assert.equal(missingReply.response.status, 404);
  assert.deepEqual(missingReply.body, { message: "Concern not found." });

  // A complaint the student filed is not the supervisor's to read.
  const mine = await jsonRequest(`/api/complaints/student/${student.student_id}`, {
    headers: authHeaders(studentToken),
  });
  const complaints = Array.isArray(mine.body) ? mine.body : mine.body.complaints || [];
  if (complaints.length > 0) {
    const id = complaints[0].id;
    const owner = await jsonRequest(`/api/complaints/${id}/messages`, {
      headers: authHeaders(studentToken),
    });
    assert.equal(owner.response.status, 200);
    assert.ok(Array.isArray(owner.body.messages));

    const outsider = await jsonRequest(`/api/complaints/${id}/messages`, {
      headers: authHeaders(supervisor.token),
    });
    assert.equal(outsider.response.status, 404);
  }

  // An empty reply, on a real concern the coordinator can reach.
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const concern = (await pool.query(
    `INSERT INTO complaints (student_id, report_type, category, description) VALUES ($1, 'student', 'Conduct', 'Empty reply test.') RETURNING id`,
    [student.student_id]
  )).rows[0].id;
  try {
    const emptyReply = await jsonRequest(
      `/api/complaints/${concern}/messages`,
      jsonBody(coordinatorToken, "POST", { message: "" })
    );
    assert.equal(emptyReply.response.status, 400);
  } finally {
    await pool.query(`DELETE FROM complaints WHERE id = $1`, [concern]);
    await pool.end();
  }
});

test("a task attachment must be an allowed file type and only a supervisor can send one", async () => {
  const supervisor = await supervisorSession();
  const form = (name, type) => {
    const body = new FormData();
    body.append("student_id", student.student_id);
    body.append("title", "Attachment check");
    body.append("due_date", "2099-01-01");
    body.append("attachment", new Blob([name.endsWith(".pdf") ? sampleFiles.pdf : "x"], { type }), name);
    return body;
  };

  const executable = await jsonRequest("/api/tasks", {
    method: "POST",
    headers: authHeaders(supervisor.token),
    body: form("tool.exe", "application/x-msdownload"),
  });
  assert.equal(executable.response.status, 400);

  const asStudent = await jsonRequest("/api/tasks", {
    method: "POST",
    headers: authHeaders(studentToken),
    body: form("brief.pdf", "application/pdf"),
  });
  assert.equal(asStudent.response.status, 403);

  const unknownTask = await jsonRequest("/api/tasks/0", {
    method: "PUT",
    headers: authHeaders(supervisor.token),
    body: (() => {
      const body = form("brief.pdf", "application/pdf");
      body.append("priority", "Low");
      return body;
    })(),
  });
  assert.equal(unknownTask.response.status, 404);

  const mine = await jsonRequest(`/api/tasks/student/${student.student_id}`, {
    headers: authHeaders(studentToken),
  });
  assert.equal(mine.response.status, 200);
  assert.ok(mine.body.every((task) => "attachment_file" in task && "attachment_name" in task));
});

test("review undo routes are supervisor-only and refuse what cannot be undone", async () => {
  const supervisor = await supervisorSession();

  for (const path of ["/api/tasks/0/review/undo", "/api/documents/0/review/undo"]) {
    const asStudent = await jsonRequest(path, { method: "POST", headers: authHeaders(studentToken) });
    assert.equal(asStudent.response.status, 403);

    const nothingToUndo = await jsonRequest(path, {
      method: "POST",
      headers: authHeaders(supervisor.token),
    });
    assert.equal(nothingToUndo.response.status, 409);
  }

  const notANumber = await jsonRequest("/api/tasks/abc/review/undo", {
    method: "POST",
    headers: authHeaders(supervisor.token),
  });
  assert.equal(notANumber.response.status, 404);

  const absenceUndo = await jsonRequest(
    "/api/absences/0/review",
    jsonBody(supervisor.token, "PATCH", { status: "Pending" })
  );
  assert.equal(absenceUndo.response.status, 404);
});

test("a supervisor only reaches their own interns' schedule, incidents and evaluations", async () => {
  const supervisor = await supervisorSession();

  const schedule = await jsonRequest(
    `/api/supervisor/interns/${student.student_id}/schedule`,
    { headers: authHeaders(supervisor.token) }
  );
  assert.equal(schedule.response.status, 200);
  assert.ok(Array.isArray(schedule.body.schedule));

  const stranger = await jsonRequest("/api/supervisor/interns/no-such-student/schedule", {
    headers: authHeaders(supervisor.token),
  });
  assert.equal(stranger.response.status, 403);

  const asStudent = await jsonRequest(
    `/api/supervisor/interns/${student.student_id}/schedule`,
    { headers: authHeaders(studentToken) }
  );
  assert.equal(asStudent.response.status, 403);

  const incident = new FormData();
  incident.append("reported_student_id", "no-such-student");
  incident.append("category", "Other");
  incident.append("description", "About a student who is not this supervisor's intern.");
  const foreignIncident = await jsonRequest("/api/complaints/supervisor", {
    method: "POST",
    headers: authHeaders(supervisor.token),
    body: incident,
  });
  assert.equal(foreignIncident.response.status, 403);

  const badRating = await jsonRequest(
    "/api/evaluations/0",
    jsonBody(supervisor.token, "PUT", { rating: 9 })
  );
  assert.equal(badRating.response.status, 400);

  const notMine = await jsonRequest(
    "/api/evaluations/0",
    jsonBody(supervisor.token, "PUT", { rating: 4 })
  );
  assert.equal(notMine.response.status, 404);

  const studentEdit = await jsonRequest(
    "/api/evaluations/0",
    jsonBody(studentToken, "PUT", { rating: 4 })
  );
  assert.equal(studentEdit.response.status, 403);

  const removeMissing = await jsonRequest("/api/evaluations/0", {
    method: "DELETE",
    headers: authHeaders(supervisor.token),
  });
  assert.equal(removeMissing.response.status, 404);
});

test("a supervisor who still has active interns cannot be deactivated", async () => {
  const supervisor = await supervisorSession();
  const id = supervisor.supervisor.supervisor_id;

  const refused = await jsonRequest(
    `/api/coordinator/supervisors/${id}/status`,
    jsonBody(coordinatorToken, "PATCH", { is_active: false })
  );
  assert.equal(refused.response.status, 409);
  assert.match(refused.body.message, /active intern/);

  // The account is untouched: its session still works.
  const stillActive = await jsonRequest(`/api/supervisor/${id}/interns`, {
    headers: authHeaders(supervisor.token),
  });
  assert.equal(stillActive.response.status, 200);
});

test("student and supervisor edits validate hours, supervisors and duplicate emails", async () => {
  const supervisor = await supervisorSession();
  const path = `/api/coordinator/students/${student.student_id}`;

  for (const required_hours of [-1, "many", 99999]) {
    const refused = await jsonRequest(path, jsonBody(coordinatorToken, "PUT", { required_hours }));
    assert.equal(refused.response.status, 400);
  }

  const unknownSupervisor = await jsonRequest(
    path,
    jsonBody(coordinatorToken, "PUT", { supervisor_id: "no-such-supervisor" })
  );
  assert.equal(unknownSupervisor.response.status, 400);

  const duplicateEmail = await jsonRequest(
    `/api/coordinator/supervisors/${supervisor.supervisor.supervisor_id}`,
    jsonBody(coordinatorToken, "PUT", { email: supervisor.supervisor.email })
  );
  // Saving an account's own email back is not a duplicate.
  assert.equal(duplicateEmail.response.status, 200);

  const badHoursOnCreate = await jsonRequest(
    "/api/coordinator/students",
    jsonBody(coordinatorToken, "POST", {
      student_id: "T-HOURS",
      email: "t.hours@example.com",
      password: "TemporaryPass123!",
      name: "Bad Hours",
      required_hours: -20,
    })
  );
  assert.equal(badHoursOnCreate.response.status, 400);
});

test("the coordinator dashboard count matches the flagged list", async () => {
  const [dashboard, flagged] = await Promise.all([
    jsonRequest("/api/coordinator/dashboard", { headers: authHeaders(coordinatorToken) }),
    jsonRequest("/api/coordinator/discrepancies", { headers: authHeaders(coordinatorToken) }),
  ]);
  assert.equal(dashboard.response.status, 200);
  assert.equal(flagged.response.status, 200);
  if (flagged.body.discrepancies.length < 300) {
    assert.equal(dashboard.body.flaggedAttendance, flagged.body.discrepancies.length);
  }
});

test("student records, reassignment and settling are coordinator-only and validated", async (t) => {
  const supervisor = await supervisorSession();
  const id = supervisor.supervisor.supervisor_id;

  const overview = await jsonRequest(
    `/api/coordinator/students/${student.student_id}/overview`,
    { headers: authHeaders(coordinatorToken) }
  );
  assert.equal(overview.response.status, 200);
  assert.equal(overview.body.student.student_id, student.student_id);
  assert.ok(!("password" in overview.body.student));
  for (const key of ["attendance", "tasks", "documents", "evaluations", "absences", "schedule"]) {
    assert.ok(Array.isArray(overview.body[key]), key);
  }

  const asSupervisor = await jsonRequest(
    `/api/coordinator/students/${student.student_id}/overview`,
    { headers: authHeaders(supervisor.token) }
  );
  assert.equal(asSupervisor.response.status, 403);

  const sameSupervisor = await jsonRequest(
    `/api/coordinator/supervisors/${id}/reassign`,
    jsonBody(coordinatorToken, "POST", { to: id })
  );
  assert.equal(sameSupervisor.response.status, 400);

  const unknownTarget = await jsonRequest(
    `/api/coordinator/supervisors/${id}/reassign`,
    jsonBody(coordinatorToken, "POST", { to: "no-such-supervisor" })
  );
  assert.equal(unknownTarget.response.status, 400);

  const supervisorMoves = await jsonRequest(
    `/api/coordinator/supervisors/${id}/reassign`,
    jsonBody(supervisor.token, "POST", { to: "anyone" })
  );
  assert.equal(supervisorMoves.response.status, 403);

  // A log that does not exist is not found, in the words a log outside the
  // coordinator's scope gets (idor.test.cjs), before anything else.
  const missingLog = await jsonRequest(
    "/api/coordinator/attendance/0/acknowledge",
    jsonBody(coordinatorToken, "POST", {})
  );
  assert.equal(missingLog.response.status, 404);
  assert.deepEqual(missingLog.body, { message: "Attendance record not found." });

  const supervisorSettles = await jsonRequest(
    "/api/coordinator/attendance/0/acknowledge",
    jsonBody(supervisor.token, "POST", {})
  );
  assert.equal(supervisorSettles.response.status, 403);

  const withdrawMissing = await jsonRequest("/api/coordinator/announcements/0", {
    method: "DELETE",
    headers: authHeaders(coordinatorToken),
  });
  assert.equal(withdrawMissing.response.status, 404);

  const companies = await jsonRequest("/api/coordinator/companies", {
    headers: authHeaders(coordinatorToken),
  });
  assert.equal(companies.response.status, 200);
  assert.ok(Array.isArray(companies.body.companies));

  // The demo student has an active supervisor, so the coordinator does not
  // review their documents.
  const coordinatorReview = await jsonRequest(
    "/api/documents/999999999/review",
    jsonBody(coordinatorToken, "PATCH", { status: "Approved" })
  );
  assert.equal(coordinatorReview.response.status, 404);

  // Only a flagged rejection can be settled: a real log of the demo
  // student's, pending (a missing id is "not found" since Task 4, above).
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const log = (await pool.query(
    `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status)
     VALUES ($1, '2001-05-07', '2001-05-07 08:00', '2001-05-07 17:00', 8, 'Pending') RETURNING id`,
    [student.student_id]
  )).rows[0].id;
  try {
    const nothingToSettle = await jsonRequest(
      `/api/coordinator/attendance/${log}/acknowledge`,
      jsonBody(coordinatorToken, "POST", {})
    );
    assert.equal(nothingToSettle.response.status, 409);
  } finally {
    await pool.query(`DELETE FROM attendance WHERE id = $1`, [log]);
    await pool.end();
  }
});

test("the account wipe tool is gone", async () => {
  // The trial-phase tool that deleted accounts and their records was
  // removed. Nobody can reach it, whoever they are and whatever they send.
  const path = "/api/coordinator/accounts/wipe";
  const target = { student_ids: [student.student_id], supervisor_ids: [] };

  const anonymous = await jsonRequest(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...target, password: coordinatorPassword }),
  });
  assert.equal(anonymous.response.status, 404);

  const asStudent = await jsonRequest(
    path,
    jsonBody(studentToken, "POST", { ...target, password: studentPassword })
  );
  assert.equal(asStudent.response.status, 404);

  const asCoordinator = await jsonRequest(
    path,
    jsonBody(coordinatorToken, "POST", { ...target, password: coordinatorPassword })
  );
  assert.equal(asCoordinator.response.status, 404);

  // The account named in the request is untouched.
  const stillThere = await jsonRequest(
    `/api/student/${encodeURIComponent(student.student_id)}`,
    { headers: authHeaders(studentToken) }
  );
  assert.equal(stillThere.response.status, 200);
});

test("time-in is refused without a passed camera check", async () => {
  const photo = () => new Blob([sampleFiles.jpg], { type: "image/jpeg" });
  const timeIn = (extra = {}) => {
    const form = new FormData();
    form.set("student_id", student.student_id);
    form.set("image", photo(), "attendance.jpg");
    for (const [key, value] of Object.entries(extra)) form.set(key, value);
    return jsonRequest("/api/attendance", {
      method: "POST",
      headers: authHeaders(studentToken),
      body: form,
    });
  };

  // Asked first on purpose: a server too old to know this route would also
  // accept the photo below and record a real time-in, so stop here instead.
  const challenge = await jsonRequest("/api/attendance/liveness-challenge", {
    method: "POST",
    headers: authHeaders(studentToken),
  });
  assert.equal(
    challenge.response.status,
    200,
    "the server under test predates the camera check; restart it with the current code"
  );

  const noTicket = await timeIn();
  assert.equal(noTicket.response.status, 400);
  assert.match(noTicket.body.message, /camera check/i);

  // Head turns only, one or two of them, never the same twice.
  const { level, prompts, spare } = challenge.body;
  assert.ok(["standard", "strict"].includes(level));
  assert.ok(prompts.length >= 1 && prompts.length <= 2);
  assert.ok(prompts.every((prompt) => prompt === "turn-left" || prompt === "turn-right"));
  assert.equal(new Set(prompts).size, prompts.length);
  assert.equal(challenge.body.expires_in, 600);
  if (level === "standard") assert.equal(spare, null);

  // A ticket alone is not enough: the report must cover every prompt on it.
  const nothingDone = await timeIn({
    liveness_ticket: challenge.body.ticket,
    liveness_report: JSON.stringify({ completed: prompts.slice(1), flash: "passed" }),
  });
  assert.equal(nothingDone.response.status, 400);

  // A sign-in token is not a camera-check ticket.
  const wrongTicket = await timeIn({
    liveness_ticket: studentToken,
    liveness_report: JSON.stringify({ completed: challenge.body.prompts, flash: "passed" }),
  });
  assert.equal(wrongTicket.response.status, 400);
});

test("only a supervisor can record a time-in in person, and only for their own intern", async () => {
  const supervisor = await supervisorSession();
  const record = (token, fields, withPhoto = true) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    if (withPhoto) {
      form.set("image", new Blob([sampleFiles.jpg], { type: "image/jpeg" }), "intern.jpg");
    }
    return jsonRequest("/api/supervisor/attendance/record", {
      method: "POST",
      headers: authHeaders(token),
      body: form,
    });
  };

  const asStudent = await record(studentToken, {
    student_id: student.student_id,
    reason: "Camera not working",
  });
  assert.equal(asStudent.response.status, 403);

  const foreign = await record(supervisor.token, {
    student_id: "no-such-student",
    reason: "Camera not working",
  });
  assert.equal(foreign.response.status, 403);

  const noReason = await record(supervisor.token, { student_id: student.student_id, reason: "" });
  assert.equal(noReason.response.status, 400);

  const noPhoto = await record(
    supervisor.token,
    { student_id: student.student_id, reason: "Camera not working" },
    false
  );
  assert.equal(noPhoto.response.status, 400);
});

test("analytics covers every day of the chosen period and keeps its figures consistent", async () => {
  const headers = authHeaders(coordinatorToken);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" });

  for (const days of [14, 30, 90]) {
    const { response, body } = await jsonRequest(`/api/coordinator/analytics?days=${days}`, {
      headers,
    });
    assert.equal(response.status, 200);
    assert.equal(body.days, days);

    // One row per calendar day, quiet days included, ending today.
    assert.equal(body.attendanceTrend.length, days);
    assert.equal(body.attendanceTrend.at(-1).day, day.format(new Date()));
    const daysSeen = new Set(body.attendanceTrend.map((row) => row.day));
    assert.equal(daysSeen.size, days);

    // The headline figures are the sum of what the chart shows.
    const charted = body.attendanceTrend.reduce((sum, row) => sum + row.hours, 0);
    assert.ok(Math.abs(charted - body.period.hours) < 0.01);
    const logs = body.attendanceTrend.reduce((sum, row) => sum + row.logs, 0);
    assert.equal(logs, body.period.logs);
    assert.equal(
      body.period.verified + body.period.pending + body.period.rejected,
      body.period.logs
    );
    const { cameraChecked, bySupervisor, unchecked } = body.period.capture;
    assert.equal(cameraChecked + bySupervisor + unchecked, body.period.logs);
  }

  // An unknown period falls back to 14 days.
  const fallback = await jsonRequest("/api/coordinator/analytics?days=7", { headers });
  assert.equal(fallback.body.days, 14);

  const { body } = await jsonRequest("/api/coordinator/analytics", { headers });
  // Every active student sits in exactly one progress band and one company row.
  const banded = body.progress.bands.reduce((sum, band) => sum + band.count, 0);
  assert.equal(banded, body.progress.students);
  const placed = body.companies.reduce((sum, company) => sum + company.students, 0);
  assert.equal(placed, body.progress.students);
  // The task stages are always all four, in working order.
  assert.deepEqual(
    body.taskFunnel.map((stage) => stage.status),
    ["Pending", "In Progress", "Submitted", "Reviewed"]
  );

  // Analytics, the dashboard and Monitoring count the same active students.
  const [dashboard, monitoring] = await Promise.all([
    jsonRequest("/api/coordinator/dashboard", { headers }),
    jsonRequest("/api/coordinator/monitoring", { headers }),
  ]);
  assert.equal(dashboard.body.students.active, body.progress.students);
  assert.equal(monitoring.body.students.length, body.progress.students);
  assert.equal(dashboard.body.hoursTrend.length, 14);
  assert.ok(Math.abs(dashboard.body.totalHoursLogged - body.progress.hours) < 0.01);
});

/*
| Route sweep
|
| Reads every route out of the source, so a route added later is covered
| without touching this file. Requests carry no body and use ids that do
| not exist, so nothing is created or changed.
|
*/

const fs = require("node:fs");
const nodePath = require("node:path");

// The only routes that may answer without a token.
const PUBLIC_ROUTES = new Set([
  "GET /api/health",
  "GET /api/health/ready",
  "GET /api/test-db",
  // Registered only when ALLOW_TEST_WRITES=true; proves the safe error answer.
  "GET /api/__test/throw",
  "GET /api/__test/not-found",
  // Registered only when ALLOW_TEST_WRITES=true; the job-queue tests (test/jobs.test.cjs).
  "POST /api/__test/jobs/echo",
  "GET /api/__test/jobs",
  "POST /api/login/student",
  "POST /api/login/supervisor",
  "POST /api/login/coordinator",
  // Phase 1.6: the OJT Director signs in the same way.
  "POST /api/login/director",
  // Phase 1.7: the IT administrator too, and the maintenance notice every portal reads.
  "POST /api/login/admin",
  "GET /api/system-notice",
  "POST /api/auth/password-reset/request",
  "POST /api/auth/password-reset/confirm",
  "GET /api/push/vapid-public-key",
  "POST /api/client-errors",
  // Plan D: MFA challenge completion, anonymous problem reports, anonymous beta feedback, and public release notes.
  "POST /api/auth/mfa",
  "POST /api/problem-reports",
  "POST /api/feedback",
  "GET /api/whats-new",
  "POST /api/view-as/end",
]);

function readRoutes() {
  const routes = [];
  for (const file of ["server.ts", "routes/extensions.ts", "routes/console.ts", "routes/academics.ts", "routes/supervisorDesk.ts", "routes/offlineTimeIn.ts", "routes/attachments.ts", "routes/programme.ts", "routes/deliverables.ts", "routes/requirements.ts", "routes/evaluationForm.ts", "routes/appeals.ts", "routes/messages.ts", "routes/accountDetails.ts", "routes/projections.ts", "routes/institution.ts", "routes/timeRecord.ts", "routes/passkeys.ts", "routes/traineeRecord.ts", "routes/clearance.ts", "routes/director.ts", "routes/admin.ts", "routes/finalGrades.ts", "routes/htes.ts", "routes/overtime.ts", "routes/geofence.ts", "routes/companyChoices.ts", "routes/monitoringPlan.ts", "routes/hardCopies.ts", "routes/completionDecision.ts", "routes/semesters.ts", "routes/roles.ts", "routes/instructor.ts", "routes/instructorAccounts.ts", "routes/departments.ts", "routes/supervisorProfile.ts", "routes/templates.ts", "routes/imports.ts", "routes/opsCenter.ts", "routes/query.ts", "routes/announcements.ts", "routes/offlineReports.ts"]) {
    const text = fs.readFileSync(
      nodePath.join(__dirname, "..", "src", file),
      "utf8"
    );
    const pattern =
      /\bapp\.(get|post|put|patch|delete)\(\s*(["'`])([^"'`]+)\2/g;
    const starts = [...text.matchAll(pattern)];
    starts.forEach((match, index) => {
      const end =
        index + 1 < starts.length ? starts[index + 1].index : text.length;
      const body = text.slice(match.index, end);
      // Whatever sits between the path and the handler is middleware.
      const head = body.slice(
        0,
        body.search(/async\s*\(|\(\s*_?req\b|\(\s*req\s*,/)
      );
      let roles = null;
      const roleCall = head.match(/requireRole\(([^)]*)\)/);
      if (roleCall) roles = [...roleCall[1].matchAll(/"(\w+)"/g)].map((m) => m[1]);
      else if (/requireCoordinator/.test(head)) roles = ["coordinator"];
      // Phase 1.6: the Director's guards (server.ts).
      else if (/requireDirector/.test(head)) roles = ["director"];
      else if (/requireStaff|requireOffice/.test(head)) roles = ["coordinator", "director"];
      // Phase 1.7: the IT administrator's.
      else if (/requireAdmin/.test(head)) roles = ["admin"];
      // Plan B Task 6: a faculty account acting as an instructor, and the roles routes any signed-in account may call.
      else if (/requireInstructor/.test(head)) roles = ["instructor"];
      else if (/requireAnyone/.test(head)) roles = ["student", "supervisor", "coordinator", "instructor", "director", "admin"];
      routes.push({
        method: match[1].toUpperCase(),
        path: match[3],
        key: `${match[1].toUpperCase()} ${match[3]}`,
        roles,
        where: `${file}:${text.slice(0, match.index).split("\n").length}`,
      });
    });
  }
  return routes;
}

const sweepRoutes = readRoutes();
const fillParams = (path, value) =>
  path.replace(/:\w+/g, encodeURIComponent(value));

async function sweepStatus(route, token, paramValue = "sweep-0000") {
  const response = await fetch(
    new URL(fillParams(route.path, paramValue), apiBaseUrl),
    {
      method: route.method,
      headers: token ? authHeaders(token) : {},
    }
  );
  await response.body?.cancel();
  return response.status;
}

test("the route sweep finds the routes", () => {
  // A floor, not an exact count: it only guards against the sweep silently
  // reading nothing if the route files move or change style.
  assert.ok(sweepRoutes.length >= 100, `found only ${sweepRoutes.length} routes`);
});

test("only the listed routes are open to anyone", () => {
  const open = sweepRoutes.filter((route) => !route.roles).map((route) => route.key);
  assert.deepEqual(
    open.sort(),
    [...PUBLIC_ROUTES].sort(),
    "a route without a sign-in check must be added to PUBLIC_ROUTES on purpose"
  );
});

test("every protected route refuses a request with no token or a bad one", async () => {
  for (const route of sweepRoutes.filter((r) => r.roles)) {
    assert.equal(
      await sweepStatus(route, null),
      401,
      `${route.key} (${route.where}) should refuse a request with no token`
    );
    assert.equal(
      await sweepStatus(route, "not.a.token"),
      401,
      `${route.key} (${route.where}) should refuse a made-up token`
    );
  }
});

test("every protected route refuses a signed-in user of the wrong role", async () => {
  const supervisor = await supervisorSession();
  const tokens = {
    student: studentToken,
    supervisor: supervisor.token,
    coordinator: coordinatorToken,
  };

  for (const route of sweepRoutes.filter((r) => r.roles)) {
    for (const [role, token] of Object.entries(tokens)) {
      if (route.roles.includes(role)) continue;
      assert.equal(
        await sweepStatus(route, token),
        403,
        `${route.key} (${route.where}) should refuse a ${role}`
      );
    }
  }
});

test("a student cannot use their token on another student's routes", async () => {
  const mine = sweepRoutes.filter(
    (route) => route.roles?.includes("student") && /:studentId\b/.test(route.path)
  );
  assert.ok(mine.length >= 15, `found only ${mine.length} student-scoped routes`);

  for (const route of mine) {
    const status = await sweepStatus(route, studentToken, "SOMEONE-ELSE-0000");
    assert.ok(
      status === 403 || status === 404,
      `${route.key} (${route.where}) answered ${status} for another student's id`
    );
  }
});
test("API answers are marked as not to be stored, except the two public ones", async () => {
  const stored = (path, token) =>
    fetch(new URL(path, apiBaseUrl), {
      headers: token ? authHeaders(token) : {},
    }).then(async (response) => {
      await response.body?.cancel();
      return response.headers.get("cache-control");
    });

  const id = encodeURIComponent(student.student_id);
  assert.equal(await stored(`/api/dashboard/${id}`, studentToken), "private, no-store");
  assert.equal(await stored("/api/coordinator/dashboard", coordinatorToken), "private, no-store");
  // A refusal says who is not signed in; it is not stored either.
  assert.equal(await stored(`/api/dashboard/${id}`, null), "private, no-store");

  assert.notEqual(await stored("/api/health", null), "private, no-store");
  assert.notEqual(await stored("/api/push/vapid-public-key", null), "private, no-store");

  // The live stream keeps its own header.
  assert.match(await stored("/api/events", coordinatorToken), /no-cache/);
});
test("an upload must really be the kind of file its name says", async () => {
  const supervisor = await supervisorSession();
  const timeIn = (bytes, name, type) => {
    const form = new FormData();
    form.set("student_id", student.student_id);
    form.set("image", new Blob([bytes], { type }), name);
    return jsonRequest("/api/attendance", {
      method: "POST",
      headers: authHeaders(studentToken),
      body: form,
    });
  };

  // Text renamed to .jpg, sent with an image type: the name and the claimed
  // type agree, the content does not.
  const renamed = await timeIn(Buffer.from("just some text"), "photo.jpg", "image/jpeg");
  assert.equal(renamed.response.status, 400);
  assert.match(renamed.body.message, /not a real JPG file/i);

  // A PNG sent under a .jpg name.
  const wrongKind = await timeIn(sampleFiles.png, "photo.jpg", "image/jpeg");
  assert.equal(wrongKind.response.status, 400);
  assert.match(wrongKind.body.message, /not a real JPG file/i);

  // A real JPEG gets past the file check; it is then refused only because
  // no camera check came with it.
  const real = await timeIn(sampleFiles.jpg, "photo.jpg", "image/jpeg");
  assert.equal(real.response.status, 400);
  assert.match(real.body.message, /camera check/i);

  // The same check guards the other upload routes: a task attachment...
  const task = new FormData();
  task.append("student_id", student.student_id);
  task.append("title", "Signature check");
  task.append("due_date", "2099-01-01");
  task.append("attachment", new Blob(["MZ not a pdf"], { type: "application/pdf" }), "brief.pdf");
  const fakePdf = await jsonRequest("/api/tasks", {
    method: "POST",
    headers: authHeaders(supervisor.token),
    body: task,
  });
  assert.equal(fakePdf.response.status, 400);
  assert.match(fakePdf.body.message, /not a real PDF file/i);

  // ...and a requirement document.
  const document = new FormData();
  document.append("doc_type", "Resume");
  document.append("file", new Blob(["plain text"], {
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  }), "resume.docx");
  const fakeDocx = await jsonRequest("/api/documents", {
    method: "POST",
    headers: authHeaders(studentToken),
    body: document,
  });
  assert.equal(fakeDocx.response.status, 400);
  assert.match(fakeDocx.body.message, /not a real DOCX file/i);
});
/*
| Crash reports from the browser
*/

test("a crash report keeps four short fields and nothing else", () => {
  // The rule itself, loaded straight from the source.
  require("tsx/cjs");
  const { clientErrorRecord, createRateLimiter } = require("../src/services/clientErrors.ts");

  const record = clientErrorRecord({
    message: "  Cannot read properties of undefined  ",
    stack: "Error: x\n    at Page (index.js:1:1)",
    route: "/reset-password?token=secret-token#top",
    version: "1f5c9a1",
    // None of these may survive.
    token: "Bearer abc",
    student_id: "DEMO-STU-0001",
    email: "someone@example.com",
    userAgent: "Mozilla/5.0",
    extra: { nested: true },
  });
  assert.deepEqual(Object.keys(record).sort(), ["message", "route", "stack", "version"]);
  assert.equal(record.message, "Cannot read properties of undefined");
  assert.equal(record.route, "/reset-password", "the query string is dropped");
  assert.equal(record.version, "1f5c9a1");

  const long = clientErrorRecord({
    message: "m".repeat(5000),
    stack: "s".repeat(50000),
    route: "/" + "r".repeat(5000),
    version: "v".repeat(500),
  });
  assert.equal(long.message.length, 500);
  assert.equal(long.stack.length, 4000);
  assert.equal(long.route.length, 200);
  assert.equal(long.version.length, 40);

  assert.equal(clientErrorRecord({ stack: "no message" }), null);
  assert.equal(clientErrorRecord({ message: 42 }), null);
  assert.equal(clientErrorRecord("text"), null);
  assert.equal(clientErrorRecord(null), null);
  assert.equal(clientErrorRecord({ message: "x", route: "javascript:alert(1)" }).route, "");
  assert.equal(clientErrorRecord({ message: "x", version: "<script>" }).version, "");

  // The limiter: ten in a window, then refused until the window passes.
  const allowed = createRateLimiter(10, 60_000);
  const results = Array.from({ length: 12 }, () => allowed("one-address", 1_000));
  assert.deepEqual(results, [...Array(10).fill(true), false, false]);
  assert.equal(allowed("another-address", 1_000), true, "each address is counted alone");
  assert.equal(allowed("one-address", 62_000), true, "a new window starts after a minute");
});

test("the crash report route is size-capped, validated and rate-limited", async () => {
  const send = (body, raw = false) =>
    fetch(new URL("/api/client-errors", apiBaseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: raw ? body : JSON.stringify(body),
    }).then(async (response) => {
      await response.body?.cancel();
      return response.status;
    });

  // Too large and unreadable bodies are refused before anything is counted.
  assert.equal(await send({ message: "x", stack: "s".repeat(20_000) }), 413);
  assert.equal(await send("{not json", true), 400);

  // Reports are accepted up to the limit, then refused. An earlier run in
  // the same minute may already have used some of the allowance.
  const statuses = [];
  for (let attempt = 0; attempt < 12; attempt += 1) {
    statuses.push(await send({ message: "Test crash report", route: "/test", version: "test" }));
  }
  assert.ok(statuses.every((status) => status === 204 || status === 429), statuses.join(","));
  assert.ok(statuses.filter((status) => status === 204).length <= 10, statuses.join(","));
  assert.equal(statuses.at(-1), 429, "the limit is reached within twelve reports");
  const firstRefusal = statuses.indexOf(429);
  assert.ok(statuses.slice(firstRefusal).every((status) => status === 429), "once refused, it stays refused");
});
test("monitoring takes an optional date range and is unchanged without one", async () => {
  const headers = authHeaders(coordinatorToken);
  const get = (query = "") => jsonRequest(`/api/coordinator/monitoring${query}`, { headers });

  const plain = await get();
  assert.equal(plain.response.status, 200);
  assert.deepEqual(Object.keys(plain.body), ["students"], "no new top-level field without a range");
  for (const row of plain.body.students) {
    assert.equal("period_hours" in row, false, "no period fields without a range");
    assert.equal("period_logs" in row, false);
  }

  // Empty parameters are the same as none (a cleared date field).
  const empty = await get("?from=&to=");
  assert.deepEqual(empty.body, plain.body);

  // A range that covers everything: the period equals the whole.
  const all = await get("?from=2000-01-01&to=2099-12-31");
  assert.equal(all.response.status, 200);
  assert.deepEqual(all.body.period, { from: "2000-01-01", to: "2099-12-31" });
  assert.equal(all.body.students.length, plain.body.students.length);
  for (const row of all.body.students) {
    const whole = plain.body.students.find((item) => item.student_id === row.student_id);
    assert.equal(row.period_hours, whole.hours_rendered, "period hours equal total hours");
    // Everything that was there before is still there, with the same value.
    for (const key of Object.keys(whole)) assert.deepEqual(row[key], whole[key], key);
  }

  // A range before any log: nothing in the period, overall progress intact.
  const none = await get("?from=1990-01-01&to=1990-12-31");
  for (const row of none.body.students) {
    const whole = plain.body.students.find((item) => item.student_id === row.student_id);
    assert.equal(row.period_hours, 0);
    assert.equal(row.period_logs, 0);
    assert.equal(row.hours_rendered, whole.hours_rendered);
    assert.equal(row.completion, whole.completion);
  }

  // One-sided ranges are allowed, and splitting the timeline loses nothing.
  const [before, after] = await Promise.all([get("?to=2020-12-31"), get("?from=2021-01-01")]);
  assert.deepEqual(before.body.period, { from: null, to: "2020-12-31" });
  for (const row of after.body.students) {
    const earlier = before.body.students.find((item) => item.student_id === row.student_id);
    const whole = plain.body.students.find((item) => item.student_id === row.student_id);
    assert.ok(Math.abs(earlier.period_hours + row.period_hours - whole.hours_rendered) < 0.01);
  }

  for (const bad of ["?from=10/01/2026", "?to=2026-13-40", "?from=2026-10-09&to=2026-10-01", "?from=yesterday"]) {
    assert.equal((await get(bad)).response.status, 400, bad);
  }
  assert.equal((await jsonRequest("/api/coordinator/monitoring?from=2026-01-01")).response.status, 401);
  assert.equal(
    (await jsonRequest("/api/coordinator/monitoring?from=2026-01-01", { headers: authHeaders(studentToken) })).response.status,
    403
  );
});

/*
| Break, back-to-work and time-out recorded offline
*/

test("the rules for a time recorded offline", () => {
  require("tsx/cjs");
  const { readOfflineStamp, offlineMaxAgeHours, CLOCK_SKEW_MS } = require("../src/services/offlineActions.ts");
  const now = new Date("2026-10-10T08:00:00.000Z");
  const ago = (minutes) => new Date(now.getTime() - minutes * 60_000).toISOString();
  const id = "3f2c1a9e-0b7d-4c55-9a11-7e2d5b8c4f10";
  const read = (body, action = "break", log = null) => readOfflineStamp(body, action, log, now, 12);

  // Neither field: an ordinary live request, whatever else is sent.
  assert.deepEqual(read({}), { kind: "live" });
  assert.deepEqual(read(undefined), { kind: "live" });
  assert.deepEqual(read({ note: "x" }), { kind: "live" });

  // Both fields, well formed, recent: accepted with the phone's time.
  const accepted = read({ occurred_at: ago(30), client_request_id: id });
  assert.equal(accepted.kind, "offline");
  assert.equal(accepted.requestId, id);
  assert.equal(accepted.occurredAt.toISOString(), ago(30));

  // One without the other, or malformed.
  assert.equal(read({ occurred_at: ago(30) }).status, 400);
  assert.equal(read({ client_request_id: id }).status, 400);
  assert.equal(read({ occurred_at: ago(30), client_request_id: "short" }).status, 400);
  assert.equal(read({ occurred_at: ago(30), client_request_id: "has spaces in it!" }).status, 400);
  assert.equal(read({ occurred_at: "2026-10-10 08:00", client_request_id: id }).status, 400, "no zone");
  assert.equal(read({ occurred_at: "yesterday", client_request_id: id }).status, 400);
  assert.equal(read({ occurred_at: 1791619200000, client_request_id: id }).status, 400, "a number");
  assert.equal(read({ occurred_at: "2026-13-45T25:00:00Z", client_request_id: id }).status, 400);

  // The future: refused beyond two minutes; within that, brought back to now.
  assert.equal(CLOCK_SKEW_MS, 120_000);
  assert.equal(read({ occurred_at: ago(-3), client_request_id: id }).status, 400);
  const slightlyAhead = read({ occurred_at: ago(-1), client_request_id: id });
  assert.equal(slightlyAhead.kind, "offline");
  assert.equal(slightlyAhead.occurredAt.getTime(), now.getTime());

  // Too old.
  assert.equal(read({ occurred_at: ago(12 * 60 - 1), client_request_id: id }).kind, "offline");
  const old = read({ occurred_at: ago(12 * 60 + 1), client_request_id: id }, "time-out");
  assert.equal(old.status, 409);
  assert.match(old.message, /missed time-out/);

  // Out of order: before a step already on the log.
  const log = { time_in: ago(240), break_time: ago(120), break_end_time: null };
  assert.equal(read({ occurred_at: ago(90), client_request_id: id }, "break-end", log).kind, "offline");
  assert.equal(read({ occurred_at: ago(150), client_request_id: id }, "break-end", log).status, 409);
  assert.equal(read({ occurred_at: ago(300), client_request_id: id }, "time-out", log).status, 409);

  // The age limit setting: a sensible number, or the default.
  assert.equal(offlineMaxAgeHours(undefined), 12);
  assert.equal(offlineMaxAgeHours("24"), 24);
  assert.equal(offlineMaxAgeHours("0"), 12);
  assert.equal(offlineMaxAgeHours("9999"), 12);
  assert.equal(offlineMaxAgeHours("soon"), 12);
});

test("offline steps are validated before anything is changed, and live requests are as before", async () => {
  const id = () => require("node:crypto").randomUUID();
  const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  // A log id that does not exist: nothing can be changed by these requests.
  const send = (step, body, token = studentToken) =>
    jsonRequest(
      `/api/attendance/999999999/${step}`,
      body === undefined
        ? { method: "PUT", headers: token ? authHeaders(token) : {} }
        : token
          ? jsonBody(token, "PUT", body)
          : { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
    );

  for (const step of ["break", "break-end", "time-out"]) {
    // Live requests: no body, or a body without the two fields.
    assert.equal((await send(step)).response.status, 404, `${step} with no body`);
    assert.equal((await send(step, {})).response.status, 404, `${step} with an empty body`);

    assert.equal((await send(step, { occurred_at: minutesAgo(5) })).response.status, 400, `${step} without its id`);
    assert.equal((await send(step, { client_request_id: id() })).response.status, 400, `${step} without its time`);
    assert.equal(
      (await send(step, { occurred_at: "10/10/2026 8:00", client_request_id: id() })).response.status,
      400,
      `${step} with a badly written time`
    );
    assert.equal(
      (await send(step, { occurred_at: minutesAgo(-30), client_request_id: id() })).response.status,
      400,
      `${step} in the future`
    );
    const tooOld = await send(step, { occurred_at: minutesAgo(60 * 24 * 4), client_request_id: id() });
    assert.equal(tooOld.response.status, 409, `${step} four days old`);

    // Well formed, but there is no such log of theirs: the usual answer.
    assert.equal(
      (await send(step, { occurred_at: minutesAgo(5), client_request_id: id() })).response.status,
      404,
      `${step} on a log that does not exist`
    );
    assert.equal(
      (await send(step, { occurred_at: minutesAgo(5), client_request_id: id() }, null)).response.status,
      401
    );
  }
});

test("an offline break, return and time-out are recorded once, in order, and marked", async (t) => {
  // This one writes a real log, so it runs only where that is wanted (the
  // throwaway database in CI), never by default.
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  // Iteration 18: the day's rules refuse lunch steps on an afternoon-only
  // day, so a student of the demo supervisor with no schedule (where the
  // rules do not apply) takes the steps, whatever time the test runs at.
  const f = await dayRulesFixture("OFFSTEPS");
  const student = { student_id: f.sid };
  const studentToken = f.mine.token;
  try {
  const supervisor = await supervisorSession();
  const form = new FormData();
  form.set("student_id", student.student_id);
  form.set("reason", "Automated test of offline steps");
  form.set("image", new Blob([sampleFiles.jpg], { type: "image/jpeg" }), "intern.jpg");
  const recorded = await jsonRequest("/api/supervisor/attendance/record", {
    method: "POST",
    headers: authHeaders(supervisor.token),
    body: form,
  });
  assert.ok(recorded.response.ok, JSON.stringify(recorded.body));
  const logId = recorded.body.attendance.id;
  const timeIn = new Date(recorded.body.attendance.time_in).getTime();
  const uuid = () => require("node:crypto").randomUUID();
  const step = (name, body) =>
    jsonRequest(`/api/attendance/${logId}/${name}`, jsonBody(studentToken, "PUT", body));
  // Whole seconds after the time-in, as if pressed while offline a moment ago.
  const at = (seconds) => new Date(Math.floor(timeIn / 1000) * 1000 + seconds * 1000).toISOString();
  await new Promise((resolve) => setTimeout(resolve, 4200));

  // A step dated before the time-in cannot be right.
  const before = await step("break", {
    occurred_at: new Date(timeIn - 60_000).toISOString(),
    client_request_id: uuid(),
  });
  assert.equal(before.response.status, 409);

  const breakId = uuid();
  const first = await step("break", { occurred_at: at(1), client_request_id: breakId });
  assert.equal(first.response.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.attendance.recorded_offline, true);
  assert.equal(
    new Date(first.body.attendance.break_time).toISOString(),
    at(1),
    "the time recorded is the one the phone sent"
  );

  // The same action again (the app retries until it hears back): the same
  // answer, and nothing changes.
  const again = await step("break", { occurred_at: at(1), client_request_id: breakId });
  assert.equal(again.response.status, 200);
  assert.equal(again.body.replayed, true);
  assert.equal(again.body.attendance.break_time, first.body.attendance.break_time);

  // The id cannot be reused for a different action.
  const reused = await step("break-end", { occurred_at: at(2), client_request_id: breakId });
  assert.equal(reused.response.status, 409);

  // Returning before the break started is refused; after it, accepted.
  const tooEarly = await step("break-end", {
    occurred_at: new Date(timeIn - 1000).toISOString(),
    client_request_id: uuid(),
  });
  assert.equal(tooEarly.response.status, 409);
  const back = await step("break-end", { occurred_at: at(2), client_request_id: uuid() });
  assert.equal(back.response.status, 200, JSON.stringify(back.body));

  const outId = uuid();
  // A time-out carries the note of the day's work; too short a note is refused.
  const noNote = await step("time-out", { occurred_at: at(3), client_request_id: uuid(), accomplishments: "Too short" });
  assert.equal(noNote.response.status, 400);
  const dayNote = "Encoded 40 inventory records and checked them against the ledger.";
  const out = await step("time-out", { occurred_at: at(3), client_request_id: outId, accomplishments: `  ${dayNote}  ` });
  assert.equal(out.response.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.attendance.recorded_offline, true);
  assert.equal(out.body.attendance.accomplishments, dayNote, "stored without the outer spaces");
  assert.equal(new Date(out.body.attendance.time_out).toISOString(), at(3));
  const outAgain = await step("time-out", { occurred_at: at(3), client_request_id: outId });
  assert.equal(outAgain.body.replayed, true);
  assert.equal(outAgain.body.attendance.time_out, out.body.attendance.time_out);

  // The supervisor and the student both see that the log has offline steps.
  const list = await jsonRequest(
    `/api/supervisor/attendance/${encodeURIComponent(supervisor.supervisor.supervisor_id)}`,
    { headers: authHeaders(supervisor.token) }
  );
  assert.equal(list.body.attendance.find((log) => log.id === logId).recorded_offline, true);
  assert.equal(list.body.attendance.find((log) => log.id === logId).accomplishments, dayNote, "the supervisor sees the note");
  const own = await jsonRequest(`/api/attendance/${encodeURIComponent(student.student_id)}`, {
    headers: authHeaders(studentToken),
  });
  assert.equal(own.body.attendance.find((log) => log.id === logId).recorded_offline, true);
  } finally {
    await f.pool.query(`DELETE FROM offline_action_ledger WHERE student_id = $1`, [f.sid]);
    await f.cleanup();
  }
});


/*
| Where a notification leads
*/

test("every kind of notification is given a page inside the app", () => {
  require("tsx/cjs");
  const { notificationLink, safeLink, NOTIFICATION_PAGE } = require("../src/services/notificationLinks.ts");

  // [role, type, title, expected page]: the titles the server really writes.
  const cases = [
    ["student", "attendance", "Attendance verified", "/daily-log"],
    ["student", "attendance", "Time-in recorded by your supervisor", "/daily-log"],
    ["student", "attendance", "Absence excused", "/daily-log"],
    ["student", "info", "New task assigned", "/task"],
    ["student", "info", "Revisions requested", "/task"],
    ["student", "task", "Task deadline reached", "/task"],
    ["student", "document", "Document approved", "/documents"],
    ["student", "evaluation", "New evaluation received", "/student/feedback"],
    ["student", "schedule", "OJT schedule updated", "/schedule"],
    ["student", "info", "Supervisor assigned", "/schedule"],
    ["student", "success", "Complaint resolved", "/report"],
    ["student", "info", "Reply on your complaint", "/report"],
    // The same notifications in the wording used since Round 2: "concern".
    ["student", "success", "Concern resolved", "/report"],
    ["student", "info", "Reply on your concern", "/report"],
    ["student", "info", "Welcome to INTERNet", "/student/dashboard"],
    ["student", "info", "Required hours changed", "/student/dashboard"],
    ["student", "announcement", "Announcement: Orientation", "/announcements"],
    ["supervisor", "attendance", "Attendance log awaiting verification", "/supervisor/dashboard"],
    ["supervisor", "attendance", "Attendance log ready to verify", "/supervisor/dashboard"],
    ["supervisor", "attendance", "Absence filed for review", "/supervisor/dashboard"],
    ["supervisor", "info", "Task submitted", "/supervisor/dashboard"],
    ["supervisor", "document", "Document submitted for review", "/supervisor/dashboard"],
    ["supervisor", "task", "Task past its deadline", "/supervisor/tasks"],
    ["supervisor", "attendance", "Coordinator decided an attendance log", "/supervisor/attendance"],
    ["supervisor", "info", "New intern assigned", "/supervisor/interns"],
    ["supervisor", "schedule", "Intern schedule updated", "/supervisor/interns"],
    ["supervisor", "document", "New document required", "/supervisor/documents"],
    ["supervisor", "info", "Complaint resolved", "/supervisor/complaints"],
    ["supervisor", "info", "Concern resolved", "/supervisor/complaints"],
    ["supervisor", "announcement", "Announcement: Orientation", "/supervisor/announcements"],
    ["coordinator", "warning", "New complaint filed", "/coordinator/complaints"],
    ["coordinator", "warning", "Reply on a complaint", "/coordinator/complaints"],
    ["coordinator", "warning", "New concern filed", "/coordinator/complaints"],
    ["coordinator", "warning", "Reply on a concern", "/coordinator/complaints"],
    ["coordinator", "attendance", "Attendance log rejected", "/coordinator/monitoring"],
    ["coordinator", "evaluation", "New company feedback", "/coordinator/evaluations"],
    ["coordinator", "info", "Something new", "/coordinator/notifications"],
  ];
  for (const [role, type, title, expected] of cases) {
    assert.equal(notificationLink(role, type, title), expected, `${role}: "${title}"`);
  }

  // A notification about one student takes the coordinator to that student.
  assert.equal(
    notificationLink("coordinator", "attendance", "Student completed required hours", {
      type: "student",
      id: "2021-0001 A/B",
    }),
    "/coordinator/students/2021-0001%20A%2FB"
  );
  // Nothing falls through to "no page": the full list is always the fallback.
  for (const role of ["student", "supervisor", "coordinator"]) {
    const link = notificationLink(role, undefined, "");
    assert.equal(link, NOTIFICATION_PAGE[role]);
    assert.ok(link.startsWith("/"));
  }

  // A link a caller supplies is kept only if it is a path inside the app.
  assert.equal(safeLink("/task"), "/task");
  assert.equal(safeLink("/coordinator/students/2021-0001?tab=logs"), "/coordinator/students/2021-0001?tab=logs");
  assert.equal(safeLink("https://example.com/"), null);
  assert.equal(safeLink("//example.com/x"), null);
  assert.equal(safeLink("javascript:alert(1)"), null);
  assert.equal(safeLink("task"), null);
  assert.equal(safeLink("/a b"), null);
  assert.equal(safeLink("/" + "a".repeat(400)), null);
  assert.equal(safeLink(undefined), null);
  assert.equal(safeLink(42), null);
});

test("notification lists carry the page and record for each notification", async () => {
  const supervisor = await supervisorSession();
  const lists = [
    [`/api/notifications/student/${encodeURIComponent(student.student_id)}`, studentToken],
    [`/api/notifications/supervisor/${encodeURIComponent(supervisor.supervisor.supervisor_id)}`, supervisor.token],
    [`/api/notifications/coordinator/${encodeURIComponent(coordinator.coordinator_id)}`, coordinatorToken],
  ];
  for (const [path, token] of lists) {
    const { response, body } = await jsonRequest(path, { headers: authHeaders(token) });
    assert.equal(response.status, 200, path);
    assert.ok(Array.isArray(body.notifications), path);
    for (const item of body.notifications) {
      // The three fields are always present; older rows hold nulls.
      for (const key of ["link", "entity_type", "entity_id"]) assert.ok(key in item, `${path}: ${key}`);
      if (item.link !== null) assert.match(item.link, /^\/(?!\/)/, `${path}: a path inside the app`);
      // Everything that was returned before is still returned.
      for (const key of ["id", "title", "message", "type", "is_read", "created_at"]) assert.ok(key in item, key);
    }
  }

  // Where the write test has run (CI), the notifications it caused are new
  // ones, so they must have their page and their record.
  if (process.env.ALLOW_TEST_WRITES === "true") {
    const mine = await jsonRequest(lists[0][0], { headers: authHeaders(studentToken) });
    const verified = mine.body.notifications.find((item) => item.title === "Attendance verified");
    if (verified) {
      // To the page, and since October 2026 to the log itself when the writer names it.
      assert.match(verified.link, /^\/daily-log(\?focus=attendance-\d+)?$/);
    }
    const recorded = mine.body.notifications.find((item) => item.title === "Time-in recorded by your supervisor");
    if (recorded) {
      // To the log itself; a row written before October 2026 has the page alone.
      assert.ok(
        [`/daily-log?focus=attendance-${recorded.entity_id}`, "/daily-log"].includes(recorded.link),
        recorded.link
      );
      assert.equal(recorded.entity_type, "attendance");
      assert.match(String(recorded.entity_id), /^\d+$/);
    }
  }
});


/*
| Audit log
*/

test("the audit rules name each action and keep only the listed facts", () => {
  require("tsx/cjs");
  const { auditEntryFor, AUDIT_RULES } = require("../src/services/audit.ts");
  const entry = (method, path, source = {}) =>
    auditEntryFor(method, path, { params: {}, body: {}, result: {}, ...source });

  // Every rule points at a route that exists, so a renamed route cannot
  // silently stop being logged.
  const known = new Set(sweepRoutes.map((route) => route.key));
  for (const rule of AUDIT_RULES) {
    assert.ok(known.has(`${rule.method} ${rule.path}`), `no such route: ${rule.method} ${rule.path}`);
  }
  // And every audited route is one a signed-in account must be allowed to use.
  for (const rule of AUDIT_RULES) {
    const route = sweepRoutes.find((item) => item.key === `${rule.method} ${rule.path}`);
    assert.ok(route.roles || rule.path === "/api/documents/:documentId/review", `${rule.path} has no role check`);
  }

  // Attendance: one route, three actions.
  const status = "/api/attendance/:id/status";
  assert.equal(entry("PATCH", status, { params: { id: "7" }, body: { status: "Verified" } }).action, "attendance.approve");
  assert.equal(entry("PATCH", status, { params: { id: "7" }, body: { status: "Rejected", reason: "No photo" } }).action, "attendance.rejected");
  const undone = entry("PATCH", status, { params: { id: "7" }, body: { status: "Pending" } });
  assert.deepEqual(
    { action: undone.action, type: undone.entityType, id: undone.entityId },
    { action: "attendance.undo", type: "attendance", id: "7" }
  );

  // Only the named fields are kept. A password can never be.
  const reset = entry("POST", "/api/coordinator/:kind/:id/reset-password", {
    params: { kind: "students", id: "2021-0001" },
    body: { password: "SuperSecret123!", extra: "x" },
  });
  assert.deepEqual(reset, {
    action: "account.password_reset",
    entityType: "student",
    entityId: "2021-0001",
    details: {},
  });
  const created = entry("POST", "/api/coordinator/students", {
    body: { student_id: "2021-0002", name: "A Student", email: "a@b.c", password: "SuperSecret123!", company: "Acme" },
  });
  assert.equal(created.entityId, "2021-0002");
  assert.deepEqual(created.details, { name: "A Student", company: "Acme" });
  assert.equal(JSON.stringify(AUDIT_RULES.map((rule) => rule.keep || [])).includes("password"), false);

  // Long text is cut; objects are dropped.
  const long = entry("PATCH", status, { params: { id: "1" }, body: { status: "Rejected", reason: "x".repeat(900) } });
  assert.equal(long.details.reason.length, 300);
  const odd = entry("PATCH", status, { params: { id: "1" }, body: { status: "Rejected", reason: { nested: true } } });
  assert.equal("reason" in odd.details, false);

  // Ids that only exist in the answer.
  assert.equal(
    entry("POST", "/api/supervisor/attendance/record", {
      body: { student_id: "S1", reason: "Camera broken" },
      result: { attendance: { id: 42 } },
    }).entityId,
    "42"
  );
  assert.equal(entry("PATCH", "/api/coordinator/students/:studentId/status", { params: { studentId: "S1" }, body: { is_active: false } }).action, "account.deactivate");
  assert.equal(entry("PATCH", "/api/coordinator/students/:studentId/status", { params: { studentId: "S1" }, body: { is_active: true } }).action, "account.activate");

  // Not audited: reading, and actions on one's own record.
  assert.equal(entry("GET", "/api/coordinator/students"), null);
  assert.equal(entry("PUT", "/api/attendance/:id/break"), null);
  assert.equal(entry("PATCH", status, { params: { id: "1" }, body: {} }), null, "no status, no entry");
});

test("the audit log is for the office and the administrator only (never a student or supervisor), read-only and paged", async () => {
  const path = "/api/coordinator/audit";
  assert.equal((await jsonRequest(path)).response.status, 401);
  assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403);
  const supervisor = await supervisorSession();
  assert.equal((await jsonRequest(path, { headers: authHeaders(supervisor.token) })).response.status, 403);

  const headers = authHeaders(coordinatorToken);
  const first = await jsonRequest(`${path}?limit=5`, { headers });
  assert.equal(first.response.status, 200);
  assert.ok(Array.isArray(first.body.entries));
  assert.equal(typeof first.body.total, "number");
  assert.equal(first.body.limit, 5);
  assert.ok(first.body.entries.length <= 5);
  for (const row of first.body.entries) {
    for (const key of ["id", "actor_role", "actor_id", "action", "details", "created_at"]) assert.ok(key in row, key);
    assert.equal("ip_hash" in row, false, "the address hash is not sent to the browser");
    assert.equal(JSON.stringify(row.details).toLowerCase().includes("password"), false);
  }
  // Newest first.
  const times = first.body.entries.map((row) => new Date(row.created_at).getTime());
  assert.deepEqual(times, [...times].sort((a, b) => b - a));

  // Past the end: no rows, the same total.
  const beyond = await jsonRequest(`${path}?limit=5&offset=1000000`, { headers });
  assert.equal(beyond.body.entries.length, 0);
  assert.equal(beyond.body.total, first.body.total);
  // Limits are kept within bounds.
  assert.equal((await jsonRequest(`${path}?limit=99999`, { headers })).body.limit, 200);
  assert.equal((await jsonRequest(`${path}?limit=-3&offset=-9`, { headers })).body.offset, 0);

  // Filters.
  const none = await jsonRequest(`${path}?from=1990-01-01&to=1990-12-31`, { headers });
  assert.equal(none.body.total, 0);
  assert.equal((await jsonRequest(`${path}?from=31-12-2026`, { headers })).response.status, 400);
  assert.equal((await jsonRequest(`${path}?from=2026-10-09&to=2026-10-01`, { headers })).response.status, 400);
  assert.equal((await jsonRequest(`${path}?actor_role=visitor`, { headers })).response.status, 400);
  const onlyAttendance = await jsonRequest(`${path}?action=attendance&limit=200`, { headers });
  assert.ok(onlyAttendance.body.entries.every((row) => row.action.startsWith("attendance.")));

  // There is no way to change it.
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const attempt = await jsonRequest(path, jsonBody(coordinatorToken, method, { action: "x" }));
    assert.equal(attempt.response.status, 404, `${method} must not exist`);
  }
});

test("an audited action writes exactly one row, with who did it", async (t) => {
  // Needs a real change to observe, so it runs only on a throwaway database.
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const headers = authHeaders(coordinatorToken);
  // Only this student's entries: other test files, run beside this one, write
  // account entries of their own (scope.test.cjs, permissions.test.cjs).
  const own = `entity_type=student&entity_id=${encodeURIComponent(student.student_id)}`;
  const count = async (query) => (await jsonRequest(`/api/coordinator/audit?${query}&${own}`, { headers })).body.total;
  const before = await count("action=account.deactivate");

  const id = encodeURIComponent(student.student_id);
  const off = await jsonRequest(`/api/coordinator/students/${id}/status`, jsonBody(coordinatorToken, "PATCH", { is_active: false }));
  assert.equal(off.response.status, 200, JSON.stringify(off.body));
  const on = await jsonRequest(`/api/coordinator/students/${id}/status`, jsonBody(coordinatorToken, "PATCH", { is_active: true }));
  assert.equal(on.response.status, 200, JSON.stringify(on.body));
  await auditOnceWritten(`action=account.deactivate&${own}`, headers, (_entries, body) => body.total >= before + 1);
  assert.equal(await count("action=account.deactivate"), before + 1);
  const latest = await auditOnceWritten(`action=account&limit=2&${own}`, headers, (entries) => entries[0]?.action === "account.activate");
  assert.deepEqual(latest.body.entries.map((row) => row.action), ["account.activate", "account.deactivate"]);
  for (const row of latest.body.entries) {
    assert.equal(row.actor_role, "coordinator");
    assert.equal(row.actor_id, coordinator.coordinator_id);
    assert.equal(row.entity_type, "student");
    assert.equal(row.entity_id, student.student_id);
    assert.ok(row.actor_name, "the actor's name is filled in");
  }
  // A refused request writes nothing.
  const refused = await jsonRequest(`/api/coordinator/students/${id}/status`, jsonBody(studentToken, "PATCH", { is_active: false }));
  assert.equal(refused.response.status, 403);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(await count("action=account.deactivate"), before + 1);

  // The student's sign-in from the start of this run was ended by the
  // deactivation; sign in again for any test that follows.
  const again = await login("student", studentEmail, studentPassword);
  studentToken = again.token;
});


/*
| Companies
*/

test("company records are coordinator-only and validated; the old name list is unchanged", async () => {
  const path = "/api/coordinator/company-records";
  assert.equal((await jsonRequest(path)).response.status, 401);
  assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403);
  const supervisor = await supervisorSession();
  assert.equal((await jsonRequest(path, { headers: authHeaders(supervisor.token) })).response.status, 403);

  const list = await jsonRequest(path, { headers: authHeaders(coordinatorToken) });
  assert.equal(list.response.status, 200);
  assert.ok(Array.isArray(list.body.companies));
  assert.ok(Array.isArray(list.body.unlinked));
  for (const company of list.body.companies) {
    for (const key of ["id", "name", "is_active", "active_students", "students", "supervisors"]) {
      assert.ok(key in company, key);
    }
  }

  // The route the announcements page uses still answers with plain names.
  const names = await jsonRequest("/api/coordinator/companies", { headers: authHeaders(coordinatorToken) });
  assert.equal(names.response.status, 200);
  assert.deepEqual(Object.keys(names.body), ["companies"]);
  assert.ok(names.body.companies.every((name) => typeof name === "string"));

  // Refused before anything is written.
  const post = (body) => jsonRequest(path, jsonBody(coordinatorToken, "POST", body));
  assert.equal((await post({})).response.status, 400);
  assert.equal((await post({ name: "A" })).response.status, 400);
  assert.equal((await post({ name: "Valid Name", contact_email: "not-an-email" })).response.status, 400);
  assert.equal((await post({ name: "Valid Name", moa_start: "01/02/2026" })).response.status, 400);
  assert.equal((await post({ name: "Valid Name", moa_start: "2026-06-01", moa_expiry: "2026-01-01" })).response.status, 400);
  assert.equal((await post({ name: "Valid Name", slots: -1 })).response.status, 400);
  assert.equal((await post({ name: "Valid Name", slots: 2.5 })).response.status, 400);
  assert.equal((await jsonRequest(path, jsonBody(studentToken, "POST", { name: "Valid Name" }))).response.status, 403);

  // Unknown records.
  const put = (id, body) => jsonRequest(`${path}/${id}`, jsonBody(coordinatorToken, "PUT", body));
  assert.equal((await put("999999999", { name: "Valid Name" })).response.status, 404);
  assert.equal((await put("abc", { name: "Valid Name" })).response.status, 404);
  const status = (id, body) => jsonRequest(`${path}/${id}/status`, jsonBody(coordinatorToken, "PATCH", body));
  assert.equal((await status("999999999", { is_active: false })).response.status, 404);
  assert.equal((await status("1", { is_active: "no" })).response.status, 400);
  // No route deletes a company.
  assert.equal((await jsonRequest(`${path}/1`, jsonBody(coordinatorToken, "DELETE", {}))).response.status, 404);
});

test("a company record links the accounts that carry its name, and a rename carries them along", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const path = "/api/coordinator/company-records";
  const headers = authHeaders(coordinatorToken);
  const records = async () => (await jsonRequest(path, { headers })).body;
  // The demo student and supervisor both carry this name.
  const demoName = student.company;
  assert.ok(demoName, "the demo student has a company");

  let all = await records();
  let record = all.companies.find((company) => company.name.toLowerCase() === demoName.toLowerCase());
  if (!record) {
    assert.ok(all.unlinked.some((item) => item.name.toLowerCase() === demoName.toLowerCase()), "listed as not yet recorded");
    // Different capitals and outer spaces: still the same company.
    const created = await jsonRequest(path, jsonBody(coordinatorToken, "POST", {
      name: `  ${demoName.toUpperCase()}  `,
      contact_person: "Test Contact",
      contact_email: "contact@example.com",
      moa_start: "2026-01-01",
      moa_expiry: "2027-01-01",
      slots: 5,
    }));
    assert.equal(created.response.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.company.moa_expiry, "2027-01-01");
    all = await records();
    record = all.companies.find((company) => company.id === created.body.company.id);
  }
  assert.ok(record.active_students >= 1, "the demo student is counted");
  assert.ok(record.supervisors >= 1, "the demo supervisor is counted");
  assert.ok(!all.unlinked.some((item) => item.name.toLowerCase() === demoName.toLowerCase()));

  // The same name again is refused, whatever its capitals.
  const duplicate = await jsonRequest(path, jsonBody(coordinatorToken, "POST", { name: demoName.toLowerCase() }));
  assert.equal(duplicate.response.status, 409);

  // Renaming rewrites the name on its people; renaming back restores it.
  const renamed = `${demoName} (renamed)`;
  const edit = (name) => jsonRequest(`${path}/${record.id}`, jsonBody(coordinatorToken, "PUT", { name, slots: 5 }));
  assert.equal((await edit(renamed)).response.status, 200);
  const profile = () => jsonRequest(`/api/student/${encodeURIComponent(student.student_id)}`, { headers: authHeaders(studentToken) });
  const during = await profile();
  assert.equal(JSON.stringify(during.body).includes(renamed), true, "the student now shows the new name");
  assert.equal((await edit(demoName)).response.status, 200);
  const after = await profile();
  assert.equal(JSON.stringify(after.body).includes(renamed), false);

  // An account edited to a name with no record becomes unlinked; back again, linked.
  const editStudent = (company) => jsonRequest(
    `/api/coordinator/students/${encodeURIComponent(student.student_id)}`,
    jsonBody(coordinatorToken, "PUT", { name: student.name, email: student.email, program: student.program, company })
  );
  assert.equal((await editStudent("Somewhere With No Record")).response.status, 200);
  all = await records();
  assert.ok(all.unlinked.some((item) => item.name === "Somewhere With No Record"));
  assert.equal((await editStudent(demoName)).response.status, 200);
  all = await records();
  assert.ok(!all.unlinked.some((item) => item.name === "Somewhere With No Record"));
  assert.ok(all.companies.find((company) => company.id === record.id).active_students >= 1);

  // Inactive and active again.
  const off = await jsonRequest(`${path}/${record.id}/status`, jsonBody(coordinatorToken, "PATCH", { is_active: false }));
  assert.equal(off.body.company.is_active, false);
  const on = await jsonRequest(`${path}/${record.id}/status`, jsonBody(coordinatorToken, "PATCH", { is_active: true }));
  assert.equal(on.body.company.is_active, true);
});


/*
| Paged lists
*/

test("the paging rules: what is read, refused and built", () => {
  require("tsx/cjs");
  const { readListRequest, buildListQuery, MAX_PAGE_SIZE } = require("../src/services/listQuery.ts");

  assert.deepEqual(readListRequest({}).request, { limit: null, offset: 0, q: "", status: "", from: "", to: "" });
  assert.equal(readListRequest({ limit: "25", offset: "50" }).request.limit, 25);
  assert.equal(readListRequest({ limit: "99999" }).request.limit, MAX_PAGE_SIZE);
  for (const bad of [{ limit: "0" }, { limit: "-1" }, { limit: "ten" }, { limit: "1.5" }, { offset: "-1" }, { offset: "x" },
    { from: "2026/10/01" }, { to: "2026-13-40" }, { from: "2026-10-09", to: "2026-10-01" }, { q: "x".repeat(101) }]) {
    assert.ok("problem" in readListRequest(bad), JSON.stringify(bad));
  }

  const sql = "SELECT a.id, a.status, s.name AS student_name, a.date FROM a ORDER BY a.date DESC LIMIT 300";
  const options = { order: "date DESC, id DESC", search: ["student_name"], status: "status", date: "date" };
  const request = (overrides) => ({ limit: null, offset: 0, q: "", status: "", from: "", to: "", ...overrides });

  // Nothing asked for: the route's own query runs untouched.
  assert.equal(buildListQuery(sql, 1, options, request({})), null);
  // Parameters the route does not offer are ignored, not applied.
  assert.equal(buildListQuery(sql, 1, { order: "date DESC" }, request({ q: "ana", status: "Pending", from: "2026-01-01" })), null);

  const built = buildListQuery(sql, 1, options, request({ limit: 10, offset: 20, q: "50%_off", status: "Pending", from: "2026-10-01", to: "2026-10-31" }));
  // Values are parameters, numbered after the route's own.
  assert.deepEqual(built.values, ["%50\\%\\_off%", "Pending", "2026-10-01", "2026-10-31", 10, 20]);
  assert.deepEqual(built.countValues, ["%50\\%\\_off%", "Pending", "2026-10-01", "2026-10-31"]);
  assert.match(built.rowsSql, /ILIKE \$2/);
  assert.match(built.rowsSql, /LIMIT \$6 OFFSET \$7$/);
  assert.match(built.rowsSql, /ORDER BY page\."date" DESC, page\."id" DESC/);
  // The route's fixed cap is lifted for a paged request; nothing typed reaches the SQL.
  assert.equal(/LIMIT 300/.test(built.rowsSql), false);
  assert.equal(built.rowsSql.includes("50%_off"), false);
  assert.equal(built.rowsSql.includes("Pending"), false);
  assert.equal(/LIMIT|OFFSET/.test(built.countSql), false);

  // A column name can only come from the route, and must look like one.
  assert.throws(() => buildListQuery(sql, 0, { order: "name; DROP TABLE x" }, request({ limit: 5 })));
  assert.throws(() => buildListQuery(sql, 0, { order: "name", search: ['x" OR 1=1 --'] }, request({ q: "a" })));
});

test("list routes page on request and are unchanged without it", async () => {
  const supervisor = await supervisorSession();
  const lists = [
    ["/api/coordinator/students", "students", coordinatorToken],
    ["/api/coordinator/supervisors", "supervisors", coordinatorToken],
    ["/api/coordinator/complaints", "complaints", coordinatorToken],
    ["/api/coordinator/documents", "documents", coordinatorToken],
    ["/api/coordinator/discrepancies", "discrepancies", coordinatorToken],
    [`/api/supervisor/attendance/${encodeURIComponent(supervisor.supervisor.supervisor_id)}`, "attendance", supervisor.token],
  ];
  for (const [path, key, token] of lists) {
    const get = (query = "") => jsonRequest(`${path}${query}`, { headers: authHeaders(token) });
    const whole = await get();
    assert.equal(whole.response.status, 200, path);
    assert.ok(Array.isArray(whole.body[key]), `${path}: ${key}`);
    for (const added of ["total", "limit", "offset"]) {
      assert.equal(added in whole.body, false, `${path}: no ${added} without paging`);
    }
    const all = whole.body[key];

    // First page.
    const first = await get("?limit=1");
    assert.equal(first.response.status, 200, `${path}?limit=1 ${JSON.stringify(first.body)}`);
    assert.equal(first.body.limit, 1);
    assert.equal(first.body.offset, 0);
    assert.equal(first.body[key].length, Math.min(1, first.body.total));
    assert.ok(first.body.total >= all.length, `${path}: total covers every row`);
    if (all.length > 0) assert.deepEqual(first.body[key][0], all[0], `${path}: the same first row, in the same order`);

    // Last page, and one past the end.
    if (first.body.total > 0) {
      const last = await get(`?limit=1&offset=${first.body.total - 1}`);
      assert.equal(last.body[key].length, 1, `${path}: last page`);
    }
    const beyond = await get(`?limit=5&offset=${first.body.total + 100}`);
    assert.equal(beyond.body[key].length, 0);
    assert.equal(beyond.body.total, first.body.total);

    // Everything in two pages equals the whole.
    if (all.length >= 2 && first.body.total === all.length) {
      const half = Math.ceil(all.length / 2);
      const [a, b] = await Promise.all([get(`?limit=${half}`), get(`?limit=${half}&offset=${half}`)]);
      assert.deepEqual([...a.body[key], ...b.body[key]].map((row) => row.id), all.map((row) => row.id), `${path}: pages join up`);
    }

    // Refused when badly written; still role-checked.
    for (const bad of ["?limit=0", "?limit=abc", "?offset=-2", "?from=01-02-2026", "?from=2026-10-09&to=2026-10-01"]) {
      assert.equal((await get(bad)).response.status, 400, `${path}${bad}`);
    }
    assert.equal((await jsonRequest(`${path}?limit=1`)).response.status, 401);
    assert.equal((await jsonRequest(`${path}?limit=1`, { headers: authHeaders(studentToken) })).response.status, 403);
  }

  // A supervisor still only reaches their own interns' logs when paging.
  const other = await jsonRequest("/api/supervisor/attendance/SOMEONE-ELSE?limit=5", { headers: authHeaders(supervisor.token) });
  assert.ok([403, 404].includes(other.response.status), `another supervisor's list answered ${other.response.status}`);

  // Filters narrow the list and never widen it.
  const everyone = await jsonRequest("/api/coordinator/students?limit=200", { headers: authHeaders(coordinatorToken) });
  const nobody = await jsonRequest("/api/coordinator/students?limit=200&q=zzzz-no-such-student", { headers: authHeaders(coordinatorToken) });
  assert.equal(nobody.body.total, 0);
  const demo = await jsonRequest(`/api/coordinator/students?limit=200&q=${encodeURIComponent(student.student_id)}`, { headers: authHeaders(coordinatorToken) });
  assert.ok(demo.body.total >= 1 && demo.body.total <= everyone.body.total);
  const past = await jsonRequest("/api/coordinator/discrepancies?limit=50&from=1990-01-01&to=1990-12-31", { headers: authHeaders(coordinatorToken) });
  assert.equal(past.body.total, 0);
});


/*
| Terms
*/

test("terms are coordinator-only and validated", async () => {
  const path = "/api/coordinator/terms";
  assert.equal((await jsonRequest(path)).response.status, 401);
  assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403);

  const list = await jsonRequest(path, { headers: authHeaders(coordinatorToken) });
  assert.equal(list.response.status, 200);
  assert.ok(Array.isArray(list.body.terms));
  assert.equal(typeof list.body.unassigned_active_students, "number");

  const post = (body) => jsonRequest(path, jsonBody(coordinatorToken, "POST", body));
  assert.equal((await post({})).response.status, 400);
  assert.equal((await post({ name: "T", start_date: "2026-01-01", end_date: "2026-05-01" })).response.status, 400);
  assert.equal((await post({ name: "A term", start_date: "01/01/2026", end_date: "2026-05-01" })).response.status, 400);
  assert.equal((await post({ name: "A term", start_date: "2026-06-01", end_date: "2026-01-01" })).response.status, 400);
  assert.equal((await jsonRequest(path, jsonBody(studentToken, "POST", { name: "A term", start_date: "2026-01-01", end_date: "2026-05-01" }))).response.status, 403);

  // Unknown terms.
  for (const action of ["close", "reopen", "students"]) {
    assert.equal((await jsonRequest(`${path}/999999999/${action}`, jsonBody(coordinatorToken, "POST", { unassigned: true }))).response.status, 404, action);
    assert.equal((await jsonRequest(`${path}/abc/${action}`, jsonBody(coordinatorToken, "POST", {}))).response.status, 404, action);
  }
  assert.equal((await jsonRequest(`${path}/999999999`, jsonBody(coordinatorToken, "PUT", { name: "A term", start_date: "2026-01-01", end_date: "2026-05-01" }))).response.status, 404);
  // No route deletes a term.
  assert.equal((await jsonRequest(`${path}/1`, jsonBody(coordinatorToken, "DELETE", {}))).response.status, 404);

  // The student list's term filter.
  const students = (query) => jsonRequest(`/api/coordinator/students${query}`, { headers: authHeaders(coordinatorToken) });
  assert.equal((await students("?term=abc")).response.status, 400);
  assert.equal((await students("?term=999999999")).body.students.length, 0);
  const all = await students("");
  const without = await students("?term=none");
  assert.ok(without.body.students.length <= all.body.students.length);
  for (const row of all.body.students) assert.ok("term_id" in row && "term_name" in row);
});

test("closing a term deactivates its students and keeps their records; reopening restores them", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const path = "/api/coordinator/terms";
  const headers = authHeaders(coordinatorToken);
  const name = `Test term ${Date.now()}`;
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

  const created = await jsonRequest(path, jsonBody(coordinatorToken, "POST", { name, start_date: "2026-01-01", end_date: "2099-12-31" }));
  assert.equal(created.response.status, 201, JSON.stringify(created.body));
  const id = created.body.term.id;
  assert.equal(created.body.term.students, 0);
  assert.equal((await jsonRequest(path, jsonBody(coordinatorToken, "POST", { name: name.toUpperCase(), start_date: "2026-01-01", end_date: "2026-02-01" }))).response.status, 409);

  // Put the demo student in it.
  const bad = await jsonRequest(`${path}/${id}/students`, jsonBody(coordinatorToken, "POST", { student_ids: [] }));
  assert.equal(bad.response.status, 400);
  const added = await jsonRequest(`${path}/${id}/students`, jsonBody(coordinatorToken, "POST", { student_ids: [student.student_id] }));
  assert.equal(added.body.count, 1, JSON.stringify(added.body));
  const inTerm = await jsonRequest(`/api/coordinator/students?term=${id}`, { headers });
  assert.deepEqual(inTerm.body.students.map((row) => row.student_id), [student.student_id]);
  assert.equal(inTerm.body.students[0].term_name, name);

  const attendanceBefore = await jsonRequest(`/api/attendance/${encodeURIComponent(student.student_id)}`, { headers: authHeaders(studentToken) });
  const logsBefore = attendanceBefore.body.attendance.length;

  // Close: the student can no longer sign in, and nothing of theirs is gone.
  const closed = await jsonRequest(`${path}/${id}/close`, jsonBody(coordinatorToken, "POST", {}));
  assert.equal(closed.response.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.deactivated, 1);
  assert.equal((await jsonRequest(`${path}/${id}/close`, jsonBody(coordinatorToken, "POST", {}))).response.status, 409);
  const refused = await jsonRequest("/api/login/student", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: studentEmail, password: studentPassword }) });
  assert.notEqual(refused.response.status, 200, "a student of a closed term cannot sign in");
  const record = await jsonRequest(`/api/coordinator/students?term=${id}&status=inactive`, { headers });
  assert.equal(record.body.students.length, 1, "the student is still listed, as inactive");
  assert.equal((await jsonRequest(`${path}/${id}/students`, jsonBody(coordinatorToken, "POST", { student_ids: [student.student_id] }))).response.status, 409);

  // Reopen: exactly that student is active again.
  const reopened = await jsonRequest(`${path}/${id}/reopen`, jsonBody(coordinatorToken, "POST", {}));
  assert.equal(reopened.body.reactivated, 1, JSON.stringify(reopened.body));
  assert.equal((await jsonRequest(`${path}/${id}/reopen`, jsonBody(coordinatorToken, "POST", {}))).response.status, 409);
  const again = await login("student", studentEmail, studentPassword);
  studentToken = again.token;
  const attendanceAfter = await jsonRequest(`/api/attendance/${encodeURIComponent(student.student_id)}`, { headers: authHeaders(studentToken) });
  assert.equal(attendanceAfter.body.attendance.length, logsBefore, "every attendance log is still there");

  // A student created while a term is running joins it by itself.
  const terms = (await jsonRequest(path, { headers })).body.terms;
  const running = terms.find((term) => !term.is_closed && term.start_date <= today && term.end_date >= today);
  assert.ok(running, "a term is running today");
});


test("monitoring can be narrowed to one term and is unchanged without it", async () => {
  const headers = authHeaders(coordinatorToken);
  const get = (query = "") => jsonRequest(`/api/coordinator/monitoring${query}`, { headers });

  const all = await get();
  assert.equal(all.response.status, 200);
  assert.deepEqual(Object.keys(all.body), ["students"]);

  assert.equal((await get("?term=abc")).response.status, 400);
  assert.equal((await get("?term=1;drop")).response.status, 400);
  assert.equal((await get("?term=999999999")).body.students.length, 0, "an unknown term has nobody");

  // Every active student is in exactly one of: a term, or no term.
  const terms = (await jsonRequest("/api/coordinator/terms", { headers })).body.terms;
  let counted = (await get("?term=none")).body.students.length;
  for (const term of terms) {
    const inTerm = await get(`?term=${term.id}`);
    assert.equal(inTerm.response.status, 200);
    assert.equal(inTerm.body.students.length, term.active_students, `${term.name}: the same count as the Terms page`);
    counted += inTerm.body.students.length;
  }
  assert.equal(counted, all.body.students.length);

  // It combines with the date range.
  const both = await get("?term=none&from=2000-01-01&to=2099-12-31");
  assert.equal(both.response.status, 200);
  assert.deepEqual(both.body.period, { from: "2000-01-01", to: "2099-12-31" });
  assert.equal((await jsonRequest("/api/coordinator/monitoring?term=none", { headers: authHeaders(studentToken) })).response.status, 403);
});

test("the accomplishment note at time-out is optional, and checked when it is sent", async () => {
  // A log id that does not exist: nothing can be changed by these requests.
  const timeOut = (body) =>
    jsonRequest("/api/attendance/999999999/time-out", jsonBody(studentToken, "PUT", body));

  // Not sent: as before (an older copy of the app sends nothing).
  assert.equal((await timeOut({})).response.status, 404);
  // Sent but not a real note: refused before anything else.
  for (const bad of ["", "   ", "Done.", "x".repeat(1001), 42, ["a list"], { a: 1 }]) {
    const refused = await timeOut({ accomplishments: bad });
    assert.equal(refused.response.status, 400, JSON.stringify(bad).slice(0, 30));
    assert.match(refused.body.message, /what you accomplished/i);
  }
  // A real note on a log that is not theirs: the usual answer.
  assert.equal(
    (await timeOut({ accomplishments: "Filed and labelled the week's delivery receipts." })).response.status,
    404
  );
  // Every attendance row now says what was accomplished, or null.
  const own = await jsonRequest(`/api/attendance/${encodeURIComponent(student.student_id)}`, {
    headers: authHeaders(studentToken),
  });
  for (const log of own.body.attendance) assert.ok("accomplishments" in log);
});


/*
| Student contact details and "my coordinator"
*/

test("a student keeps their own contact details; only their staff can read them", async () => {
  const id = encodeURIComponent(student.student_id);
  const put = (body, token = studentToken, target = id) =>
    jsonRequest(`/api/students/${target}/contact`, jsonBody(token, "PUT", body));
  const profile = () => jsonRequest(`/api/students/${id}/profile`, { headers: authHeaders(studentToken) });

  // Only the student, and only their own.
  assert.equal((await jsonRequest(`/api/students/${id}/contact`, { method: "PUT" })).response.status, 401);
  assert.equal((await put({ phone: "09171234567" }, coordinatorToken)).response.status, 403);
  assert.equal((await put({ phone: "09171234567" }, studentToken, "SOMEONE-ELSE")).response.status, 403);

  // Refused before anything is saved.
  for (const bad of [{ phone: "call me" }, { phone: "123" }, { phone: 9171234567 }, { emergency_contact_phone: "0917-123-4567-ext-99999" },
    { emergency_contact_name: "x".repeat(151) }, { emergency_contact_name: "A" }]) {
    assert.equal((await put(bad)).response.status, 400, JSON.stringify(bad).slice(0, 50));
  }

  const before = (await profile()).body.student;
  for (const key of ["phone", "emergency_contact_name", "emergency_contact_phone"]) assert.ok(key in before, key);

  // Save, read back, then put everything back as it was.
  const saved = await put({ phone: " +63 917 123 4567 ", emergency_contact_name: "Maria Santos", emergency_contact_phone: "(075) 123-4567" });
  assert.equal(saved.response.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.contact, { phone: "+63 917 123 4567", emergency_contact_name: "Maria Santos", emergency_contact_phone: "(075) 123-4567" });
  // A field that is not sent is left alone; an empty one is cleared.
  const partial = await put({ phone: "" });
  assert.deepEqual(partial.body.contact, { phone: null, emergency_contact_name: "Maria Santos", emergency_contact_phone: "(075) 123-4567" });
  // The name-and-email route still answers as it did, and does not touch these.
  const unchanged = await jsonRequest(`/api/students/${id}/profile`, jsonBody(studentToken, "PUT", { name: before.name, email: before.email }));
  assert.equal(unchanged.response.status, 200);
  assert.equal((await profile()).body.student.emergency_contact_name, "Maria Santos");

  // Their supervisor and the coordinator can read them.
  const supervisor = await supervisorSession();
  const interns = await jsonRequest(`/api/supervisor/${encodeURIComponent(supervisor.supervisor.supervisor_id)}/interns`, { headers: authHeaders(supervisor.token) });
  const intern = interns.body.interns.find((item) => item.student_id === student.student_id);
  assert.equal(intern.emergency_contact_name, "Maria Santos");

  const restore = await put({
    phone: before.phone ?? "",
    emergency_contact_name: before.emergency_contact_name ?? "",
    emergency_contact_phone: before.emergency_contact_phone ?? "",
  });
  assert.equal(restore.response.status, 200);
  assert.deepEqual(
    restore.body.contact,
    { phone: before.phone, emergency_contact_name: before.emergency_contact_name, emergency_contact_phone: before.emergency_contact_phone }
  );
});

test("a student is told who their coordinator is, and nothing private about them", async () => {
  const { response, body } = await jsonRequest(`/api/students/${encodeURIComponent(student.student_id)}/profile`, { headers: authHeaders(studentToken) });
  assert.equal(response.status, 200);
  assert.ok(body.coordinator, "there is an active coordinator");
  assert.deepEqual(Object.keys(body.coordinator).sort(), ["coordinator_id", "department", "email", "mobile", "name", "office_hours", "position"], "the id is what a message is addressed to; the mobile only when they show it");
  assert.equal(typeof body.coordinator.name, "string");
  assert.match(body.coordinator.email, /@/);
  // Their supervisor too, for the Profile card: who they are and how to reach them at work.
  if (body.supervisor) {
    assert.deepEqual(Object.keys(body.supervisor).sort(), ["company", "department", "email", "mobile", "name", "office_hours", "position", "supervisor_id"]);
  }
});

test("students and supervisors can list the announcements meant for them", async () => {
  const supervisor = await supervisorSession();
  assert.equal((await jsonRequest("/api/announcements")).response.status, 401);
  // The coordinator has their own list, with who each one was sent to.
  assert.equal((await jsonRequest("/api/announcements", { headers: authHeaders(coordinatorToken) })).response.status, 403);

  for (const token of [studentToken, supervisor.token]) {
    const { response, body } = await jsonRequest("/api/announcements", { headers: authHeaders(token) });
    assert.equal(response.status, 200);
    assert.ok(Array.isArray(body.announcements));
    for (const item of body.announcements) {
      // What was said and when; not who else it went to.
      assert.deepEqual(Object.keys(item).sort(), ["created_at", "id", "message", "title"]);
    }
    const times = body.announcements.map((item) => new Date(item.created_at).getTime());
    assert.deepEqual(times, [...times].sort((a, b) => b - a), "newest first");
  }
});

test("an announcement reaches only the audience and company it was sent to", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const supervisor = await supervisorSession();
  const stamp = Date.now();
  const send = (body) => jsonRequest("/api/coordinator/announcements", jsonBody(coordinatorToken, "POST", body));
  const mine = async (token) => (await jsonRequest("/api/announcements", { headers: authHeaders(token) })).body.announcements.map((item) => item.title);

  const forStudents = `Students only ${stamp}`;
  const forSupervisors = `Supervisors only ${stamp}`;
  const forOtherCompany = `Another company ${stamp}`;
  const sent = [];
  for (const body of [
    { title: forStudents, message: "For students.", audience: "students" },
    { title: forSupervisors, message: "For supervisors.", audience: "supervisors" },
  ]) {
    const result = await send(body);
    assert.ok(result.response.ok, JSON.stringify(result.body));
    sent.push(result.body.announcement.id);
  }
  // One for a company nobody in the demo data belongs to is refused or reaches nobody.
  const other = await send({ title: forOtherCompany, message: "Elsewhere.", audience: "everyone", company: "A Company With No One" });
  if (other.response.ok) sent.push(other.body.announcement.id);

  const studentSees = await mine(studentToken);
  const supervisorSees = await mine(supervisor.token);
  assert.ok(studentSees.includes(forStudents) && !studentSees.includes(forSupervisors));
  assert.ok(supervisorSees.includes(forSupervisors) && !supervisorSees.includes(forStudents));
  assert.ok(!studentSees.includes(forOtherCompany) && !supervisorSees.includes(forOtherCompany));

  // The notification each got opens the announcements page.
  const notes = await jsonRequest(`/api/notifications/student/${encodeURIComponent(student.student_id)}`, { headers: authHeaders(studentToken) });
  const note = notes.body.notifications.find((item) => item.title === `Announcement: ${forStudents}`);
  assert.equal(note?.link, "/announcements");

  // Withdrawn: gone from the list.
  for (const id of sent) {
    const gone = await jsonRequest(`/api/coordinator/announcements/${id}`, jsonBody(coordinatorToken, "DELETE", {}));
    assert.ok(gone.response.ok, JSON.stringify(gone.body));
  }
  assert.ok(!(await mine(studentToken)).includes(forStudents));
});

/*
| The forgot-to-time-out reminder
*/

/** Runs one of backend/src/scripts with tsx, the way npm runs it, and returns what it printed. */
function runBackendScript(file, ...args) {
  const { execFileSync } = require("node:child_process");
  return execFileSync(process.execPath, [nodePath.join(__dirname, "../node_modules/tsx/dist/cli.mjs"), nodePath.join(__dirname, "../src/scripts", file), ...args], {
    cwd: nodePath.join(__dirname, ".."),
    env: process.env,
    encoding: "utf8",
  });
}

// A pool on the throwaway database, for the few checks that have no route
// to go through. Refuses anything that is not on this machine.
function localTestPool() {
  const url = new URL(process.env.DATABASE_PUBLIC_URL || "");
  assert.ok(allowedLocalHosts.has(url.hostname), "direct database tests are for a local database only");
  const { Pool } = require("pg");
  return new Pool({ connectionString: url.toString(), options: "-c timezone=Asia/Manila" });
}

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
const shiftDay = (date, days) => {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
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

/*
|--------------------------------------------------------------------------
| Round 2, Phase 4: the supervisor's day
|--------------------------------------------------------------------------
*/

const needsWrites = (t) => {
  if (process.env.ALLOW_TEST_WRITES === "true") return false;
  t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
  return true;
};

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

/** A throwaway student of the demo supervisor, signed in, with a log today and helpers. */
async function rejectionFixture(label) {
  require("tsx/cjs");
  const { phToday } = require("../src/services/phTime.ts");
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const supervisor = await supervisorSession();
  const sid = `${label}-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const email = `${sid.toLowerCase()}@rejection.test`;
  await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, supervisor_id, campus_id) VALUES ($1, $2, $3, $4, TRUE, $5, (SELECT id FROM campuses WHERE code = 'LN'))`, [sid, email, await bcrypt.hash("Rejection123!", 4), `Check ${label}`, supervisor.supervisor.supervisor_id]);
  const mine = await login("student", email, "Rejection123!");
  /** A log `daysAgo` days back (0: today), open or closed, with lunch as given. */
  const log = async ({ daysAgo = 0, open = true, lunch = "none", photo = true } = {}) =>
    (await pool.query(
      `INSERT INTO attendance (student_id, date, time_in, break_time, break_end_time, time_out, hours, status, image_url)
       VALUES ($1, $2::date, NOW() - INTERVAL '3 hours',
               CASE WHEN $3 IN ('open', 'ended') THEN NOW() - INTERVAL '2 hours' END,
               CASE WHEN $3 = 'ended' THEN NOW() - INTERVAL '90 minutes' END,
               CASE WHEN $4 THEN NULL ELSE NOW() - INTERVAL '1 minute' END,
               CASE WHEN $4 THEN NULL ELSE 2.5 END, 'Pending', CASE WHEN $5 THEN '/uploads/rejected-photo.jpg' END)
       RETURNING id`,
      [sid, shiftDay(phToday(), -daysAgo), lunch, open, photo]
    )).rows[0].id;
  const rejectPhoto = (id, reason = "The face is out of the frame.") =>
    jsonRequest(`/api/attendance/${id}/reject-time-in`, jsonBody(supervisor.token, "POST", { reason }));
  const row = async (id) => (await pool.query(`SELECT * FROM attendance WHERE id = $1`, [id])).rows[0];
  const cleanup = async () => {
    await pool.query(`DELETE FROM notifications WHERE student_id = $1 OR message LIKE $2`, [sid, `%Check ${label}%`]);
    await pool.query(`DELETE FROM absences WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM attendance WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.end();
  };
  return { pool, supervisor, sid, mine, log, rejectPhoto, row, cleanup, phToday };
}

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

/** A throwaway student of the demo supervisor, signed in, with today's shift set around the current time. */
async function dayRulesFixture(label) {
  require("tsx/cjs");
  const { phClock, phToday } = require("../src/services/phTime.ts");
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const supervisor = await supervisorSession();
  const sid = `${label}-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const email = `${sid.toLowerCase()}@dayrules.test`;
  await pool.query(
    `INSERT INTO students (student_id, email, password, name, is_active, supervisor_id, campus_id) VALUES ($1, $2, $3, $4, TRUE, $5, (SELECT id FROM campuses WHERE code = 'LN'))`,
    [sid, email, await bcrypt.hash("DayRules123!", 4), `Rules ${label}`, supervisor.supervisor.supervisor_id]
  );
  const mine = await login("student", email, "DayRules123!");
  const privacy = await jsonRequest(`/api/students/${encodeURIComponent(sid)}/privacy`, { headers: authHeaders(mine.token) });
  await jsonRequest(`/api/students/${encodeURIComponent(sid)}/privacy/consent`, jsonBody(mine.token, "POST", { version: privacy.body.notice?.version }));
  const clock = phClock();
  const nowMinutes = Number(clock.time.slice(0, 2)) * 60 + Number(clock.time.slice(3, 5));
  const hhmm = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  const weekday = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][clock.weekday];
  /**
   * Today's shift, as minutes from now (or "HH:MM" strings, fixed), with an
   * optional lunch window; false when it would not fit in today.
   */
  const shift = async (fromNow, toNow, lunch) => {
    const at = (offset) => (typeof offset === "string" ? Number(offset.slice(0, 2)) * 60 + Number(offset.slice(3, 5)) : nowMinutes + offset);
    const times = [fromNow, toNow, ...(lunch || [])].map(at);
    if (times.some((minutes) => minutes < 0 || minutes > 23 * 60 + 59)) return false;
    await pool.query(`DELETE FROM ojt_schedule WHERE student_id = $1`, [sid]);
    await pool.query(
      `INSERT INTO ojt_schedule (student_id, day, start_time, end_time, hours, is_active, lunch_start, lunch_end)
       VALUES ($1, $2, $3::time, $4::time, 4, TRUE, $5::time, $6::time)`,
      [sid, weekday, hhmm(times[0]), hhmm(times[1]), lunch ? hhmm(times[2]) : null, lunch ? hhmm(times[3]) : null]
    );
    return { start: hhmm(times[0]), end: hhmm(times[1]), lunchStart: lunch ? hhmm(times[2]) : null, lunchEnd: lunch ? hhmm(times[3]) : null };
  };
  const recordInPerson = () => {
    const form = new FormData();
    form.set("student_id", sid);
    form.set("reason", "Day rules test");
    form.set("image", new Blob([sampleFiles.jpg], { type: "image/jpeg" }), "intern.jpg");
    return jsonRequest("/api/supervisor/attendance/record", { method: "POST", headers: authHeaders(supervisor.token), body: form });
  };
  /** A camera time-in with a passed camera check, or (`check: false`) none at all. */
  const cameraTimeIn = async ({ check = true } = {}) => {
    const form = new FormData();
    form.set("student_id", sid);
    form.set("image", new Blob([sampleFiles.jpg], { type: "image/jpeg" }), "photo.jpg");
    if (check) {
      const challenge = (await jsonRequest("/api/attendance/liveness-challenge", { method: "POST", headers: authHeaders(mine.token) })).body;
      form.set("liveness_ticket", challenge.ticket);
      form.set("liveness_report", JSON.stringify({ completed: [...challenge.prompts, ...(challenge.spare ? [challenge.spare] : [])], flash: "passed" }));
    }
    return jsonRequest("/api/attendance", { method: "POST", headers: authHeaders(mine.token), body: form });
  };
  const clearLogs = () => pool.query(`DELETE FROM attendance WHERE student_id = $1`, [sid]);
  const cleanup = async () => {
    await pool.query(`DELETE FROM notifications WHERE student_id = $1 OR message LIKE $2`, [sid, `%Rules ${label}%`]);
    await pool.query(`DELETE FROM absences WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM attendance WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM ojt_schedule WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.end();
  };
  return { pool, supervisor, sid, mine, shift, recordInPerson, cameraTimeIn, clearLogs, cleanup, phToday, nowMinutes, hhmm };
}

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
    assert.equal((await jsonRequest(path, { headers: authHeaders(coordinatorToken) })).response.status, 200);
    await jsonRequest(path, { headers: authHeaders(coordinatorToken) });
    await new Promise((resolve) => setTimeout(resolve, 400));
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
    // The privacy notice says so; its version waits for the university's text (D8).
    // Phase 1.8 added sections (draft-5), and Phase 2.1 the location check as it works (draft-6), so students agree again.
    const { PRIVACY_NOTICE } = require("../src/services/privacy.ts");
    assert.match(JSON.stringify(PRIVACY_NOTICE.sections), /image of your handwriting/);
    assert.equal(PRIVACY_NOTICE.version, "draft-6");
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


/*
|--------------------------------------------------------------------------
| Iteration 21: notifications that ask, and notifications that tell
|--------------------------------------------------------------------------
*/

test("every notification is an action or only information, and a trainee's acts are named", () => {
  require("tsx/cjs");
  const { notificationKind } = require("../src/services/notificationKinds.ts");
  const kind = (title, type = "info", link = "/somewhere") => notificationKind("student", type, title, link);
  for (const title of ["Welcome to INTERNet", "Supervisor assigned", "OJT schedule updated", "Attendance verified", "Time record certified"]) {
    assert.equal(kind(title).kind, "info", title);
    assert.equal(kind(title).actionRequired, false, title);
  }
  const expect = [
    ["Time-in photo rejected", "retake", true],
    ["Retake your time-in photo soon", "retake", true],
    ["Did you forget to time out?", "time-out", true],
    ["Attendance log rejected", "read", false],
    ["Attendance times corrected", "read", false],
    ["Task past its deadline", "submit", true],
    ["New task assigned", "open-task", true],
    ["Requirement due", "upload", true],
    ["Weekly report returned", "resubmit", true],
    ["Appeal decided", "read", false],
    ["New message", "reply", true],
  ];
  for (const [title, act, required] of expect) {
    const rule = kind(title);
    assert.equal(rule.kind, "action", title);
    assert.equal(rule.act, act, title);
    assert.equal(rule.actionRequired, required, title);
  }
  assert.equal(notificationKind("student", "announcement", "Announcement: Hello", "/announcements").kind, "info");
  assert.equal(notificationKind("supervisor", "attendance", "Attendance log awaiting verification", "/supervisor/dashboard").kind, "action");
  assert.equal(notificationKind("coordinator", "info", "Something with no page", null).kind, "info", "no page to open: information");
});

test("the trainee's routing table: each notification opens its page with the thing to spotlight", () => {
  require("tsx/cjs");
  const { resolveNotificationTarget } = require("../../my-pwa/src/lib/notificationTargets.ts");
  const open = (title, entity_type, entity_id) => resolveNotificationTarget("student", { title, entity_type, entity_id, link: "/daily-log" }).path;
  assert.equal(open("Time-in photo rejected", "attendance", 7), "/daily-log?spot=retake-photo");
  assert.equal(open("Attendance log rejected", "attendance", 7), "/schedule?view=month&log=7&spot=day-decision");
  assert.equal(open("Did you forget to time out?"), "/daily-log?spot=time-out");
  assert.equal(open("New task assigned", "task", 3), "/task?focus=task-3&spot=task-3");
  assert.equal(open("Task past its deadline", "task", 3), "/task?focus=task-3&spot=submit-3");
  assert.equal(open("Requirement due"), "/documents?spot=requirements");
  // The Weekly part of Progress reports (November 2026).
  assert.equal(open("Weekly report returned", "journal", 2), "/journal?view=weekly&spot=supervisor-note");
  assert.equal(open("Appeal decided", "attendance", 9), "/daily-log?focus=attendance-9");
  // Anything else keeps the earlier rules.
  assert.equal(resolveNotificationTarget("student", { title: "Something else", link: "/task" }).path, "/task");
});

test("the bell's two lists, and an act marking its notification done", async (t) => {
  if (needsWrites(t)) return;
  const f = await dayRulesFixture("KINDS");
  try {
    // A reminder to time out is an action that is required; timing out does it.
    await f.pool.query(
      `INSERT INTO attendance (student_id, date, time_in, status) VALUES ($1, $2::date, NOW() - INTERVAL '2 hours', 'Pending')`,
      [f.sid, f.phToday()]
    );
    const log = (await f.pool.query(`SELECT id FROM attendance WHERE student_id = $1`, [f.sid])).rows[0].id;
    await f.pool.query(
      `INSERT INTO notifications (student_id, title, message, type, is_read, link, kind, action_required)
       VALUES ($1, 'Did you forget to time out?', 'x', 'attendance', FALSE, '/daily-log', 'action', TRUE),
              ($1, 'OJT schedule updated', 'y', 'schedule', FALSE, NULL, 'info', FALSE)`,
      [f.sid]
    );
    const list = (kind) => jsonRequest(`/api/notifications/student/${encodeURIComponent(f.sid)}?limit=20&offset=0&kind=${kind}`, { headers: authHeaders(f.mine.token) });
    const actions = (await list("action")).body.notifications;
    const infos = (await list("info")).body.notifications;
    assert.ok(actions.some((item) => item.title === "Did you forget to time out?" && item.action_required && !item.acted_at));
    assert.ok(!actions.some((item) => item.title === "OJT schedule updated"));
    assert.ok(infos.some((item) => item.title === "OJT schedule updated"));
    const out = await jsonRequest(`/api/attendance/${log}/time-out`, jsonBody(f.mine.token, "PUT", {}));
    assert.equal(out.response.status, 200, JSON.stringify(out.body));
    const after = (await list("action")).body.notifications.find((item) => item.title === "Did you forget to time out?");
    assert.ok(after.acted_at, "timing out is the act the reminder asked for");
  } finally {
    await f.cleanup();
  }
});


/*
|--------------------------------------------------------------------------
| Iteration 22: passkeys for Lunch break, End break and Time out
|--------------------------------------------------------------------------
*/

/**
 * A software passkey for the tests: a real P-256 key, a "none" attestation
 * in CBOR, and assertions signed the way a phone signs them. The origin and
 * the relying party are the ones the server is set up with (FRONTEND_URL).
 */
function virtualAuthenticator() {
  const crypto = require("node:crypto");
  const origin = (process.env.FRONTEND_URL || "http://localhost:5173").replace(/\/+$/, "");
  const rpId = new URL(origin).hostname;
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const credentialId = crypto.randomBytes(16);
  let counter = 0;
  const b64 = (buffer) => Buffer.from(buffer).toString("base64url");

  // The smallest CBOR the attestation needs: maps, byte and text strings, small integers.
  const head = (major, length) => {
    if (length < 24) return Buffer.from([(major << 5) | length]);
    if (length < 256) return Buffer.from([(major << 5) | 24, length]);
    return Buffer.from([(major << 5) | 25, length >> 8, length & 255]);
  };
  const cbor = (value) => {
    if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
    if (typeof value === "string") return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
    if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
    if (value instanceof Map) {
      const parts = [head(5, value.size)];
      for (const [key, item] of value) parts.push(cbor(key), cbor(item));
      return Buffer.concat(parts);
    }
    throw new Error("cbor: unsupported value");
  };
  const coseKey = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]));
  const rpIdHash = crypto.createHash("sha256").update(rpId).digest();
  const count = () => {
    const value = Buffer.alloc(4);
    value.writeUInt32BE(counter, 0);
    return value;
  };

  return {
    id: b64(credentialId),
    /** The answer to registration options. */
    register(options) {
      const clientData = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin, crossOrigin: false }));
      const length = Buffer.alloc(2);
      length.writeUInt16BE(credentialId.length, 0);
      const authData = Buffer.concat([rpIdHash, Buffer.from([0x45]), count(), Buffer.alloc(16), length, credentialId, coseKey]);
      const attestationObject = cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
      return {
        id: b64(credentialId),
        rawId: b64(credentialId),
        type: "public-key",
        response: { clientDataJSON: b64(clientData), attestationObject: b64(attestationObject), transports: ["internal"] },
        clientExtensionResults: {},
        authenticatorAttachment: "platform",
      };
    },
    /** The answer to step (authentication) options. `counterStep` 0 is a synced passkey's. */
    sign(options, counterStep = 1) {
      counter += counterStep;
      const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin, crossOrigin: false }));
      const authData = Buffer.concat([rpIdHash, Buffer.from([0x05]), count()]);
      const signature = crypto.sign("sha256", Buffer.concat([authData, crypto.createHash("sha256").update(clientData).digest()]), privateKey);
      return {
        id: b64(credentialId),
        rawId: b64(credentialId),
        type: "public-key",
        response: { clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(signature) },
        clientExtensionResults: {},
        authenticatorAttachment: "platform",
      };
    },
    setCounter(value) {
      counter = value;
    },
  };
}

test("passkeys: registered with the phone's screen lock, listed, removed; for the student alone", async (t) => {
  for (const [method, path] of [["POST", "/api/passkeys/register/options"], ["POST", "/api/passkeys/register"], ["GET", "/api/passkeys"], ["DELETE", "/api/passkeys/1"], ["POST", "/api/passkeys/step-challenge"]]) {
    assert.equal((await jsonRequest(path, { method })).response.status, 401, path);
    assert.equal((await jsonRequest(path, { method, headers: authHeaders(coordinatorToken) })).response.status, 403, path);
  }
  if (needsWrites(t)) return;
  const f = await dayRulesFixture("PASSKEY");
  const as = (method, path, body) => jsonRequest(path, jsonBody(f.mine.token, method, body ?? {}));
  try {
    const device = virtualAuthenticator();
    const options = (await as("POST", "/api/passkeys/register/options")).body.options;
    assert.equal(options.authenticatorSelection.userVerification, "required");
    assert.equal(options.authenticatorSelection.residentKey, "preferred");
    assert.equal(options.authenticatorSelection.authenticatorAttachment, "platform");
    const saved = await as("POST", "/api/passkeys/register", { response: device.register(options), label: "Test phone" });
    assert.equal(saved.response.status, 201, JSON.stringify(saved.body));
    // The same registration answer again: its challenge is spent.
    assert.equal((await as("POST", "/api/passkeys/register", { response: device.register(options), label: "Again" })).response.status, 400);
    const listed = (await jsonRequest("/api/passkeys", { headers: authHeaders(f.mine.token) })).body.passkeys;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].device_label, "Test phone");
    assert.ok(!("public_key" in listed[0]), "the key itself stays on the server");
    assert.equal((await jsonRequest(`/api/passkeys/${listed[0].id}`, { method: "DELETE", headers: authHeaders(studentToken) })).response.status, 404, "not another student's");
    assert.equal((await jsonRequest(`/api/passkeys/${listed[0].id}`, { method: "DELETE", headers: authHeaders(f.mine.token) })).response.status, 200);
    assert.equal((await jsonRequest("/api/passkeys", { headers: authHeaders(f.mine.token) })).body.passkeys.length, 0);
    assert.equal((await as("POST", "/api/passkeys/step-challenge", { step: "break" })).body.options, null, "no passkey, no challenge");
  } finally {
    await f.pool.query(`DELETE FROM webauthn_challenges WHERE student_id = $1`, [f.sid]);
    await f.pool.query(`DELETE FROM webauthn_credentials WHERE student_id = $1`, [f.sid]);
    await f.cleanup();
  }
});

test("a step is confirmed with a passkey once per challenge, never blocked, and recorded as it happened", async (t) => {
  if (needsWrites(t)) return;
  const f = await dayRulesFixture("PKSTEP");
  const as = (method, path, body) => jsonRequest(path, jsonBody(f.mine.token, method, body ?? {}));
  try {
    const device = virtualAuthenticator();
    const registerOptions = (await as("POST", "/api/passkeys/register/options")).body.options;
    assert.equal((await as("POST", "/api/passkeys/register", { response: device.register(registerOptions), label: "Phone" })).response.status, 201);
    // A log today with no schedule (the day's rules do not apply).
    const log = (await f.pool.query(
      `INSERT INTO attendance (student_id, date, time_in, status) VALUES ($1, $2::date, NOW() - INTERVAL '3 hours', 'Pending') RETURNING id`,
      [f.sid, f.phToday()]
    )).rows[0].id;
    const row = async () => (await f.pool.query(`SELECT step_verifications FROM attendance WHERE id = $1`, [log])).rows[0].step_verifications;

    // Lunch break, confirmed.
    const challenge = (await as("POST", "/api/passkeys/step-challenge", { step: "break" })).body.options;
    assert.equal(challenge.userVerification, "required");
    const signed = device.sign(challenge);
    const lunch = await as("PUT", `/api/attendance/${log}/break`, { passkey: signed });
    assert.equal(lunch.response.status, 200, JSON.stringify(lunch.body));
    let kept = await row();
    assert.equal(kept.break.method, "passkey");
    assert.equal(kept.break.credentialId, device.id);

    // The same assertion again (a replay) is refused as a confirmation, but the step goes on: End break, failed.
    const replayed = await as("PUT", `/api/attendance/${log}/break-end`, { passkey: signed });
    assert.equal(replayed.response.status, 200, "never blocked");
    kept = await row();
    assert.equal(kept["break-end"].method, "failed");

    // Time out with no confirmation at all: 'none'. A synced passkey's counter of 0 is fine.
    const out = await as("PUT", `/api/attendance/${log}/time-out`, {});
    assert.equal(out.response.status, 200, JSON.stringify(out.body));
    kept = await row();
    assert.equal(kept["time-out"].method, "none");

    // A counter that goes back on a non-zero count fails; the challenge was still spent.
    const second = (await f.pool.query(
      `INSERT INTO attendance (student_id, date, time_in, status) VALUES ($1, $2::date, NOW() - INTERVAL '30 hours', 'Pending') RETURNING id`,
      [f.sid, shiftDay(f.phToday(), -1)]
    )).rows[0].id;
    await f.pool.query(`UPDATE webauthn_credentials SET sign_count = 50 WHERE student_id = $1`, [f.sid]);
    const back = (await as("POST", "/api/passkeys/step-challenge", { step: "break" })).body.options;
    device.setCounter(3);
    await as("PUT", `/api/attendance/${second}/break`, { passkey: device.sign(back) });
    const wrong = (await f.pool.query(`SELECT step_verifications FROM attendance WHERE id = $1`, [second])).rows[0].step_verifications;
    assert.equal(wrong.break.method, "failed");
    assert.match(wrong.break.reason, /counter/);

    // The supervisor's list shows how each step was made.
    const supervisorList = await jsonRequest(`/api/supervisor/attendance/${encodeURIComponent(f.supervisor.supervisor.supervisor_id)}`, { headers: authHeaders(f.supervisor.token) });
    const seen = supervisorList.body.attendance.find((entry) => entry.id === log);
    assert.equal(seen.step_verifications.break.method, "passkey");
  } finally {
    await f.pool.query(`DELETE FROM webauthn_challenges WHERE student_id = $1`, [f.sid]);
    await f.pool.query(`DELETE FROM webauthn_credentials WHERE student_id = $1`, [f.sid]);
    await f.cleanup();
  }
});

test("offline: vouchers carry a step challenge per step, signed on the phone and checked on arrival; an expired one still records the step", async (t) => {
  if (needsWrites(t)) return;
  const f = await dayRulesFixture("PKOFF");
  const as = (method, path, body) => jsonRequest(path, jsonBody(f.mine.token, method, body ?? {}));
  const uuid = () => require("node:crypto").randomUUID();
  try {
    const device = virtualAuthenticator();
    const registerOptions = (await as("POST", "/api/passkeys/register/options")).body.options;
    assert.equal((await as("POST", "/api/passkeys/register", { response: device.register(registerOptions), label: "Phone" })).response.status, 201);
    // Vouchers for scheduled days: every day of the week, so today is one.
    for (const day of ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]) {
      await f.pool.query(`INSERT INTO ojt_schedule (student_id, day, start_time, end_time, hours, is_active) VALUES ($1, $2, '00:00', '23:59', 8, TRUE)`, [f.sid, day]);
    }
    const { publicKey } = require("node:crypto").generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" });
    const key = await as("POST", "/api/attendance/device-key", { public_key_jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } });
    assert.equal(key.response.status, 200, JSON.stringify(key.body));
    const vouchers = await as("POST", "/api/attendance/offline-vouchers", { key_id: key.body.key_id, client_sent_at: new Date().toISOString() });
    assert.equal(vouchers.response.status, 200, JSON.stringify(vouchers.body));
    const today = vouchers.body.vouchers.find((voucher) => voucher.date === f.phToday());
    assert.ok(today, "a voucher for today");
    for (const step of ["break", "break-end", "time-out"]) assert.ok(today.step_challenges[step].challenge, step);
    // Asked again (the connection came back): the same voucher, with fresh step challenges.
    const again = (await as("POST", "/api/attendance/offline-vouchers", { key_id: key.body.key_id, client_sent_at: new Date().toISOString() })).body.vouchers.find((voucher) => voucher.date === f.phToday());

    const log = (await f.pool.query(
      `INSERT INTO attendance (student_id, date, time_in, status) VALUES ($1, $2::date, NOW() - INTERVAL '3 hours', 'Pending') RETURNING id`,
      [f.sid, f.phToday()]
    )).rows[0].id;
    // Signed with no connection, sent later with the step.
    const lunch = await as("PUT", `/api/attendance/${log}/break`, {
      occurred_at: new Date(Date.now() - 60 * 60_000).toISOString(),
      client_request_id: uuid(),
      client_sent_at: new Date().toISOString(),
      passkey: device.sign(today.step_challenges.break),
    });
    assert.equal(lunch.response.status, 200, JSON.stringify(lunch.body));
    const ledger = await f.pool.query(`SELECT verification FROM offline_action_ledger WHERE attendance_id = $1 AND action = 'break'`, [log]);
    assert.equal(ledger.rows[0].verification.method, "passkey");

    // A voucher-day challenge (asked for again: a fresh one) used on another day's log: refused as a
    // confirmation, the step still recorded.
    const yesterday = (await f.pool.query(
      `INSERT INTO attendance (student_id, date, time_in, status) VALUES ($1, $2::date, NOW() - INTERVAL '20 hours', 'Pending') RETURNING id`,
      [f.sid, shiftDay(f.phToday(), -1)]
    )).rows[0].id;
    const late = await as("PUT", `/api/attendance/${yesterday}/break`, {
      occurred_at: new Date(Date.now() - 10 * 60 * 60_000).toISOString(),
      client_request_id: uuid(),
      client_sent_at: new Date().toISOString(),
      passkey: device.sign(again.step_challenges.break),
    });
    assert.equal(late.response.status, 200, JSON.stringify(late.body));
    const lateRow = (await f.pool.query(`SELECT verification FROM offline_action_ledger WHERE attendance_id = $1`, [yesterday])).rows[0];
    assert.equal(lateRow.verification.method, "failed");
  } finally {
    await f.pool.query(`DELETE FROM offline_action_ledger WHERE student_id = $1`, [f.sid]);
    await f.pool.query(`DELETE FROM offline_vouchers WHERE student_id = $1`, [f.sid]);
    await f.pool.query(`DELETE FROM device_keys WHERE student_id = $1`, [f.sid]);
    await f.pool.query(`DELETE FROM webauthn_challenges WHERE student_id = $1`, [f.sid]);
    await f.pool.query(`DELETE FROM webauthn_credentials WHERE student_id = $1`, [f.sid]);
    await f.cleanup();
  }
});


test("on the strict level End break also runs the camera check (standard prompts), recorded and never refused for", async (t) => {
  if (needsWrites(t)) return;
  const f = await dayRulesFixture("ENDCAM");
  const as = (method, path, body) => jsonRequest(path, jsonBody(f.mine.token, method, body ?? {}));
  try {
    // Not on the strict level: no check is asked for.
    assert.deepEqual((await as("POST", "/api/attendance/liveness-challenge", { purpose: "break-end" })).body, { needed: false });
    await f.pool.query(`UPDATE students SET liveness_strict = TRUE WHERE student_id = $1`, [f.sid]);
    const challenge = (await as("POST", "/api/attendance/liveness-challenge", { purpose: "break-end" })).body;
    assert.equal(challenge.needed, true);
    assert.equal(challenge.level, "standard", "the standard prompts, not the strict ones");
    // Its ticket cannot be used for a time-in.
    const form = new FormData();
    form.set("student_id", f.sid);
    form.set("image", new Blob([sampleFiles.jpg], { type: "image/jpeg" }), "photo.jpg");
    form.set("liveness_ticket", challenge.ticket);
    form.set("liveness_report", JSON.stringify({ completed: [...challenge.prompts, ...(challenge.spare ? [challenge.spare] : [])], flash: "passed" }));
    assert.equal((await jsonRequest("/api/attendance", { method: "POST", headers: authHeaders(f.mine.token), body: form })).response.status, 400);

    const day = async (daysAgo) =>
      (await f.pool.query(
        `INSERT INTO attendance (student_id, date, time_in, break_time, status) VALUES ($1, $2::date, NOW() - INTERVAL '3 hours', NOW() - INTERVAL '1 hour', 'Pending') RETURNING id`,
        [f.sid, shiftDay(f.phToday(), -daysAgo)]
      )).rows[0].id;
    const camera = async (id) => (await f.pool.query(`SELECT step_verifications->'break-end'->>'camera' AS camera FROM attendance WHERE id = $1`, [id])).rows[0].camera;

    // With the check passed.
    const passed = await day(0);
    const done = await as("PUT", `/api/attendance/${passed}/break-end`, {
      liveness_ticket: challenge.ticket,
      liveness_report: JSON.stringify({ completed: [...challenge.prompts, ...(challenge.spare ? [challenge.spare] : [])], flash: "passed" }),
    });
    assert.equal(done.response.status, 200, JSON.stringify(done.body));
    assert.equal(await camera(passed), "passed");
    // Without it (skipped): still recorded, marked not run.
    const skipped = await day(1);
    assert.equal((await as("PUT", `/api/attendance/${skipped}/break-end`, {})).response.status, 200);
    assert.equal(await camera(skipped), "missing");
  } finally {
    await f.cleanup();
  }
});

/*
|--------------------------------------------------------------------------
| ITERATION 23: THE LANDING PAGE, THE DOORS, THE ROLE APPS
|--------------------------------------------------------------------------
*/

const pwaRoot = nodePath.join(__dirname, "..", "..", "my-pwa");

test("the landing page imports only the brand kit and its own files, and writes no colour by hand", () => {
  const dir = nodePath.join(pwaRoot, "src", "landing");
  // ../lib/helpAnswers: a role's own page asks the Help centre's questions, written once (fix.md, 2026-10-25).
  // ../brand/palette.css: the three colours (night, brass, mist) shared by the website and the app (2026-11-21 redesign).
  const allowed = [/^\.\//, /^\.\.\/brand\/(BrandLockup|PsuSeal|tokens|Wordmark|BrandIcon|geometry)$/, /^\.\.\/lib\/helpAnswers$/, /^react-dom\/server$/, /^qrcode$/, /^tailwindcss$/, /^@fontsource-variable\//, /^\.\.\/brand\/(brand|palette)\.css$/];
  for (const file of fs.readdirSync(dir)) {
    const source = fs.readFileSync(nodePath.join(dir, file), "utf8");
    // A type-only import ("import type { ReactNode } from 'react'") brings no code with it.
    const runtime = source.replace(/^import type [^;]*;?$/gm, "");
    for (const [, from] of runtime.matchAll(/(?:import|from)\s*\(?\s*["']([^"']+)["']/g)) {
      assert.ok(allowed.some((rule) => rule.test(from)), `${file} imports ${from}`);
    }
    if (file !== "qrcode.d.ts") assert.doesNotMatch(source, /#[0-9a-fA-F]{3,8}\b(?![\w-])/, `${file} has a colour written by hand`);
    // Gradients were allowed on the public pages with the 10-26 landing revisions: the PSU palette, from tokens (the line above).
    assert.doesNotMatch(source, /WCAG compliant|works fully offline|\bAI\b/i, `${file} makes a claim the brief rules out`);
  }
  // The doors and the first-open slides use the tokens too.
  for (const file of ["src/pages/Door.tsx", "src/components/Onboarding.tsx", "src/lib/doors.ts"]) {
    assert.doesNotMatch(fs.readFileSync(nodePath.join(pwaRoot, file), "utf8"), /#[0-9a-fA-F]{6}\b/, `${file} has a colour written by hand`);
  }
});

test("brand.css carries the landing page's neutrals as tokens.ts has them", () => {
  require("tsx/cjs");
  const { LANDING } = require("../../my-pwa/src/brand/tokens.ts");
  const css = fs.readFileSync(nodePath.join(pwaRoot, "src", "brand", "brand.css"), "utf8").toLowerCase();
  const kebab = (key) => key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  for (const [key, value] of Object.entries(LANDING)) {
    assert.ok(css.includes(`--land-${kebab(key)}: ${value.toLowerCase()};`), `--land-${kebab(key)}`);
  }
});

test("three role apps beside the original: their own ids, names, colours, icons and shortcuts", () => {
  require("tsx/cjs");
  const { ROLE_PALETTES } = require("../../my-pwa/src/brand/tokens.ts");
  const read = (name) => JSON.parse(fs.readFileSync(nodePath.join(pwaRoot, "public", name), "utf8"));
  assert.equal(read("manifest.json").id, "/", "the original manifest keeps its id");
  const names = { student: "INTERNet Trainee", supervisor: "INTERNet Supervisor", coordinator: "INTERNet Coordinator" };
  const png = (src) => {
    const data = fs.readFileSync(nodePath.join(pwaRoot, "public", src));
    return [data.readUInt32BE(16), data.readUInt32BE(20)];
  };
  for (const [role, name] of Object.entries(names)) {
    const manifest = read(`manifest-${role}.webmanifest`);
    assert.equal(manifest.id, `/${role}/`);
    assert.equal(manifest.name, name);
    assert.ok(manifest.short_name);
    assert.ok(manifest.start_url.startsWith(`/${role}/sign-in`));
    assert.ok(manifest.start_url.startsWith(manifest.scope));
    assert.equal(manifest.display, "standalone");
    assert.equal(manifest.theme_color, ROLE_PALETTES[role].chrome);
    assert.equal(manifest.background_color, ROLE_PALETTES[role].surface);
    for (const purpose of ["any", "maskable"]) {
      for (const side of [192, 512]) {
        const icon = manifest.icons.find((item) => item.purpose === purpose && item.sizes === `${side}x${side}`);
        assert.ok(icon, `${role} ${purpose} ${side}`);
        assert.deepEqual(png(icon.src), [side, side]);
      }
    }
    assert.ok(manifest.shortcuts.length >= 3);
  }
});

test("Vercel: the landing page at /, the app everywhere else, /login to the doors, the security headers kept", () => {
  const vercel = JSON.parse(fs.readFileSync(nodePath.join(pwaRoot, "vercel.json"), "utf8"));
  // Each role's own public page is a built file (fix.md, 2026-10-25); everything else is the app.
  assert.deepEqual(vercel.rewrites, [
    { source: "/for-trainees", destination: "/for-trainees.html" },
    { source: "/for-supervisors", destination: "/for-supervisors.html" },
    { source: "/for-coordinators", destination: "/for-coordinators.html" },
    { source: "/(.*)", destination: "/app.html" },
  ]);
  assert.deepEqual(vercel.redirects, [{ source: "/login", destination: "/#doors", permanent: false }]);
  const all = vercel.headers.find((rule) => rule.source === "/(.*)").headers;
  const csp = all.find((header) => header.key === "Content-Security-Policy").value;
  assert.match(csp, /script-src 'self'/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
  // The landing page needs nothing from another site.
  const landing = fs.readFileSync(nodePath.join(pwaRoot, "index.html"), "utf8");
  assert.doesNotMatch(landing, /https?:\/\//);
  assert.match(landing, /<!--landing-->/);
  assert.doesNotMatch(landing, /main\.tsx/);
  // The password-reset link still lands on the app's page.
  const server = fs.readFileSync(nodePath.join(__dirname, "..", "src", "server.ts"), "utf8");
  assert.match(server, /new URL\("\/reset-password", /);
});

/*
|--------------------------------------------------------------------------
| PSU REDESIGN (internet-revisions): THE PSU MARKS
|--------------------------------------------------------------------------
*/

test("the PSU marks: the app's registry and the server's keys agree, every shown mark is shipped, the wrong logo is not", () => {
  require("tsx/cjs");
  const registry = require("../../my-pwa/src/brand/psuMarks.ts");
  const server = require("../src/services/psuMarks.ts");
  const shown = registry.PSU_MARKS.filter((mark) => mark.status !== "replace");
  assert.deepEqual(
    shown.filter((mark) => mark.kind === "college").map((mark) => mark.key).sort(),
    [...server.COLLEGE_MARK_KEYS].sort()
  );
  assert.deepEqual(
    shown.filter((mark) => mark.kind === "program" || mark.kind === "major").map((mark) => mark.key).sort(),
    [...server.ORG_MARK_KEYS].sort()
  );
  const dir = nodePath.join(pwaRoot, "public", "brand", "psu");
  const size = (file) => {
    const data = fs.readFileSync(nodePath.join(dir, file));
    return [data.readUInt32BE(16), data.readUInt32BE(20)];
  };
  // 512 and 128 px wide; a mark kept whole (CHTM's wordmark) may be a pixel shorter.
  for (const mark of shown) {
    for (const [file, side] of [[`${mark.key}.png`, 512], [`${mark.key}@128.png`, 128]]) {
      const [width, height] = size(file);
      assert.equal(width, side, file);
      assert.ok(height <= side && height >= side - 2, file);
    }
  }
  // The ECOSOC logo reads "Palawan State University": never shipped, never matched.
  assert.ok(!fs.readdirSync(dir).some((file) => file.startsWith("org-abecon")));
  assert.equal(registry.getProgramMark("ABEcon"), null);
  assert.equal(server.markKey("org-abecon-ecosoc", "org"), "bad");
  // Lookups ignore case and outer spaces; the logo's CTHM finds the system's CHTM.
  assert.equal(registry.getCollegeMark("  ccs ").key, "college-ccs");
  assert.equal(registry.getCollegeMark("CTHM").key, "college-chtm");
  assert.equal(registry.getCollegeMark("CHTM").key, "college-chtm");
  assert.equal(registry.getProgramMark("bsit").key, "org-bsit-sfiti");
  assert.equal(registry.getMajorMark("BSEd", " english ").key, "org-bsed-english-afet");
  assert.equal(registry.getCollegeMark("CBPA"), null, "CBPA has no seal yet: its monogram stands in");
  assert.equal(registry.PSU_SEAL.key, "psu-seal");
  // Only the 128 px copies and the seal are kept for offline use.
  const vite = fs.readFileSync(nodePath.join(pwaRoot, "vite.config.ts"), "utf8");
  assert.match(vite, /'brand\/psu\/college-\*\[!8\]\.png'/);
  assert.match(vite, /'brand\/psu\/org-\*\[!8\]\.png'/);
});

test("migration 071: the marks are seeded without overwriting, the BSEd majors are added, and running it again changes nothing", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const pool = localTestPool();
  try {
    const sql = fs.readFileSync(nodePath.join(__dirname, "..", "migrations", "071_psu_marks.sql"), "utf8");
    const snapshot = async () =>
      (
        await pool.query(
          `SELECT 'c' AS k, short_name AS n, mark_key, NULL AS org FROM colleges
           UNION ALL SELECT 'p', short_code, mark_key, org_name FROM programs
           UNION ALL SELECT 'm', p.short_code || '/' || m.name, m.mark_key, m.org_name FROM majors m JOIN programs p ON p.id = m.program_id
           ORDER BY 1, 2`
        )
      ).rows;
    // A coordinator's own choice survives a second run.
    const ccs = await pool.query(`SELECT id, mark_key FROM colleges WHERE short_name = 'CCS'`);
    if (ccs.rows.length === 0) {
      t.skip("the PSU Lingayen colleges are not seeded here");
      return;
    }
    await pool.query(`UPDATE colleges SET mark_key = 'college-cit' WHERE id = $1`, [ccs.rows[0].id]);
    await pool.query(sql);
    const once = await snapshot();
    await pool.query(sql);
    assert.deepEqual(await snapshot(), once, "a second run changes nothing");
    assert.equal(once.find((row) => row.k === "c" && row.n === "CCS").mark_key, "college-cit");
    await pool.query(`UPDATE colleges SET mark_key = $2 WHERE id = $1`, [ccs.rows[0].id, ccs.rows[0].mark_key]);
    const bsit = once.find((row) => row.k === "p" && row.n === "BSIT");
    assert.equal(bsit.mark_key, "org-bsit-sfiti");
    assert.match(bsit.org, /SFITI/);
    assert.equal(once.find((row) => row.k === "p" && row.n === "ABEcon").mark_key, null);
    for (const major of ["English", "Filipino", "Science", "Social Studies"]) {
      assert.ok(once.some((row) => row.k === "m" && row.n === `BSEd/${major}` && row.mark_key), major);
    }
    assert.ok(!once.some((row) => row.k === "m" && row.n === "BSEd/Mathematics"), "BSEd Mathematics is unconfirmed");
  } finally {
    await pool.end();
  }
});

test("a coordinator chooses marks only from the PSU set, and the trainee's Profile and the supervisor's interns carry them", async () => {
  const academics = await jsonRequest("/api/coordinator/academics", { headers: authHeaders(coordinatorToken) });
  assert.equal(academics.response.status, 200);
  const college = academics.body.colleges[0];
  assert.ok("mark_key" in college);
  const program = academics.body.programs[0];
  assert.ok("mark_key" in program && "org_name" in program);
  const put = (path, payload) =>
    jsonRequest(path, {
      method: "PUT",
      headers: { ...authHeaders(coordinatorToken), "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  assert.equal((await put(`/api/coordinator/colleges/${college.id}`, { mark_key: "college-unknown" })).response.status, 400);
  assert.equal((await put(`/api/coordinator/colleges/${college.id}`, { mark_key: "org-bsit-sfiti" })).response.status, 400, "a college takes a college seal");
  assert.equal((await put(`/api/coordinator/programs/${program.id}`, { org_name: "x".repeat(201) })).response.status, 400);
  const kept = await put(`/api/coordinator/colleges/${college.id}`, { mark_key: college.mark_key });
  assert.equal(kept.response.status, 200);
  assert.equal(kept.body.college.mark_key, college.mark_key);
  const profile = await jsonRequest(`/api/students/${encodeURIComponent(student.student_id)}/profile`, { headers: authHeaders(studentToken) });
  assert.equal(profile.response.status, 200);
  for (const field of ["program_code", "major", "org_mark_key", "org_name", "college_short", "college_mark_key"]) {
    assert.ok(field in profile.body.student, field);
  }
  // The Time Record's seal comes from the same set.
  const institution = await jsonRequest("/api/coordinator/institution", { headers: authHeaders(coordinatorToken) });
  const saved = institution.body.institution;
  const sealPut = (seal) =>
    jsonRequest("/api/coordinator/institution", {
      method: "PUT",
      headers: { ...authHeaders(coordinatorToken), "Content-Type": "application/json" },
      body: JSON.stringify({ ...saved, seal_asset: seal }),
    });
  assert.equal((await sealPut("org-bsit-sfiti")).response.status, 400);
  const back = await sealPut(saved.seal_asset);
  assert.equal(back.response.status, 200);
  assert.equal(back.body.institution.seal_asset, saved.seal_asset);
});

test("the Messages page lists only the signed-in person's threads, newest first, with what is unread", async () => {
  const none = await jsonRequest("/api/messages/threads");
  assert.equal(none.response.status, 401);
  const listed = await jsonRequest("/api/messages/threads", { headers: authHeaders(studentToken) });
  assert.equal(listed.response.status, 200);
  assert.ok(Array.isArray(listed.body.threads));
  for (const thread of listed.body.threads) {
    assert.equal(typeof thread.id, "number");
    assert.equal(typeof thread.subject, "string");
    assert.equal(typeof thread.unread, "number");
    assert.ok(thread.with && typeof thread.with.name === "string");
  }
  const times = listed.body.threads.map((thread) => Date.parse(thread.last_message_at));
  assert.deepEqual(times, [...times].sort((a, b) => b - a));
  // Every thread listed opens for the same person.
  if (listed.body.threads[0]) {
    const opened = await jsonRequest(`/api/messages/threads/${listed.body.threads[0].id}`, { headers: authHeaders(studentToken) });
    assert.equal(opened.response.status, 200);
  }
});

test("PSU redesign: the key figures' targets are gone from the API and the app; their table is kept", async () => {
  const gone = await jsonRequest("/api/coordinator/kpi-targets", jsonBody(coordinatorToken, "PUT", { targets: { on_track: 80 } }));
  assert.equal(gone.response.status, 404);
  const pwa = nodePath.join(__dirname, "..", "..", "my-pwa", "src");
  assert.ok(!fs.existsSync(nodePath.join(pwa, "pages", "coordinator", "KpiTargetsDialog.tsx")));
  // Migrations are history: 043 still creates the table.
  assert.match(fs.readFileSync(nodePath.join(__dirname, "..", "migrations", "043_kpi_targets.sql"), "utf8"), /kpi_targets/);
});

test("PSU redesign: the coordinator's Home reads the cohort, the open appeals and this week, for the filters", async () => {
  const { response, body: data } = await jsonRequest("/api/coordinator/home", { headers: authHeaders(coordinatorToken) });
  assert.equal(response.status, 200);
  for (const key of ["total", "behind", "on_the_way", "almost_done", "required", "stations"]) assert.ok(key in data.cohort, key);
  assert.equal(data.cohort.behind + data.cohort.on_the_way + data.cohort.almost_done, data.cohort.total);
  assert.ok(data.cohort.stations.length <= 12);
  assert.equal(typeof data.appeals.count, "number");
  assert.ok(Array.isArray(data.this_week));
  assert.equal(data.evaluations.of, data.cohort.total);
  assert.deepEqual(data.scope, { college: null, program: null });

  const student = await jsonRequest("/api/coordinator/home", { headers: authHeaders(studentToken) });
  assert.ok([401, 403].includes(student.response.status));

  // The rule behind the three groups: almost done wins, then behind, then on the way.
  require("tsx/cjs");
  const { stateOf, pickStations, ALMOST_DONE_SHARE, MAX_TERM_WEEKS } = require("../src/services/coordinatorHome.ts");
  assert.equal(ALMOST_DONE_SHARE, 0.1);
  // A week count is only shown for a term of a believable length.
  assert.equal(MAX_TERM_WEEKS, 53);
  if (data.week) assert.ok(data.week.of <= MAX_TERM_WEEKS, "no week count for a term longer than a year");
  assert.equal(stateOf({ required: 480, hours: 440, at_risk: true }), "almost-done");
  assert.equal(stateOf({ required: 480, hours: 100, at_risk: true }), "behind");
  assert.equal(stateOf({ required: 480, hours: 100, at_risk: false }), "on-the-way");
  const many = Array.from({ length: 40 }, (_, index) => ({ hours: index * 10, state: index < 6 ? "behind" : "on-the-way" }));
  const picked = pickStations(many);
  assert.equal(picked.length, 12);
  assert.ok(picked.filter((row) => row.state === "behind").length >= 4);
  assert.deepEqual([...picked].sort((a, b) => a.hours - b.hours), picked);
});

test("PSU redesign, menu review: one page, one menu entry, one name, and old tab addresses still work", () => {
  require("tsx/cjs");
  const fs = require("node:fs");
  const path = require("node:path");
  const src = path.join(__dirname, "../../my-pwa/src");
  const read = (file) => fs.readFileSync(path.join(src, file), "utf8");
  const { currentEntry, matchScore } = require("../../my-pwa/src/lib/navMatch.ts");
  const { DEPARTED, HUBS, departedTo } = require("../../my-pwa/src/pages/coordinator/hubs.ts");

  // The most specific entry wins, so two entries never light together.
  const decide = [
    { key: "Decide>concerns", path: "/coordinator/resolution" },
    { key: "Decide>appeals", path: "/coordinator/resolution?tab=appeals" },
    { key: "Decide>attention", path: "/coordinator/monitoring?scope=attention" },
    { key: "Reports>monitoring", path: "/coordinator/monitoring" },
    { key: "People>companies", path: "/coordinator/companies" },
    { key: "People>supervisors", path: "/coordinator/companies?tab=supervisors", also: ["/coordinator/supervisors"] },
  ];
  assert.equal(currentEntry(decide, "/coordinator/resolution", "?tab=appeals"), "Decide>appeals");
  assert.equal(currentEntry(decide, "/coordinator/resolution", ""), "Decide>concerns");
  assert.equal(currentEntry(decide, "/coordinator/monitoring", "?scope=attention"), "Decide>attention");
  assert.equal(currentEntry(decide, "/coordinator/monitoring", "?risk=1"), "Reports>monitoring");
  assert.equal(currentEntry(decide, "/coordinator/companies/4", ""), "People>companies", "a record below a page is that page's");
  assert.equal(currentEntry(decide, "/coordinator/supervisors/9", ""), "People>supervisors");
  assert.equal(currentEntry(decide, "/coordinator/dashboard", ""), null);
  assert.equal(matchScore({ key: "x", path: "/a?tab=b" }, "/a", "?tab=c"), 0);

  // Old tab addresses of pages that left a hub go to the page, keeping the rest.
  assert.equal(departedTo("/coordinator/resolution", "?tab=evaluations&focus=7"), "/coordinator/evaluations?focus=7");
  assert.equal(departedTo("/coordinator/profile", "?section=audit&kind=student"), "/coordinator/audit?kind=student");
  assert.equal(departedTo("/coordinator/students", "?tab=terms"), "/coordinator/terms");
  assert.equal(departedTo("/coordinator/resolution", "?tab=appeals"), null);
  const app = read("App.tsx");
  for (const move of DEPARTED) {
    if (move.to === move.path) continue;
    assert.match(app, new RegExp(`path="${move.to}"`), `${move.to} is a route`);
  }
  // A hub only holds tabs of one menu group.
  assert.deepEqual(Object.keys(HUBS).sort(), ["companies", "resolution"]);

  // Each coordinator menu entry is listed once, with the title of its page.
  const layout = read("layouts/CoordinatorLayout.tsx");
  const side = layout.slice(layout.indexOf("const side: SideItem[]"));
  const leaves = [...side.matchAll(/\{ label: "([^"]+)", path: ([^,}]+)/g)].map((match) => match[1]);
  assert.equal(new Set(leaves).size, leaves.length, `no entry twice: ${leaves.join(", ")}`);
  for (const [label, file] of [["Deliverables", "pages/coordinator/Requirements.tsx"], ["Submissions", "pages/coordinator/Documents.tsx"], ["System status", "pages/coordinator/SystemStatusPage.tsx"], ["Concerns", "pages/coordinator/Complaints.tsx"], ["Holidays", "pages/coordinator/Holidays.tsx"]]) {
    assert.ok(leaves.includes(label), label);
    assert.match(read(file), new RegExp(`title="${label}"`), `${file} is titled ${label}`);
  }
  // The term has one control: the filter bar's.
  assert.ok(!fs.existsSync(path.join(src, "pages/coordinator/TermSwitcher.tsx")));
  // Help stays inside each portal.
  for (const role of ["student", "supervisor", "coordinator"]) assert.match(app, new RegExp(`path="/${role}/help"`));
  // The trainee's Feedback is its own page, not a tab that lights the Resolution Center.
  assert.match(app, /path="\/student\/feedback"\s+element=\{<StudentFeedback \/>\}/);
});

test("the supervisor's review count says how many of each kind wait, for the side menu", async () => {
  const { token } = await supervisorSession();
  const { response, body } = await jsonRequest("/api/supervisor/review-count", { headers: authHeaders(token) });
  assert.equal(response.status, 200);
  for (const key of ["time_ins", "tasks", "documents", "absences", "reports"]) assert.equal(typeof body.by_kind[key], "number", key);
  assert.equal(body.waiting, Object.values(body.by_kind).reduce((sum, count) => sum + count, 0));
});

test("the Students page's status tiles: one count for each, for the same search and filters as the list", async () => {
  const get = (query = "") => jsonRequest(`/api/coordinator/students/counts${query}`, { headers: authHeaders(coordinatorToken) });
  const { response, body } = await get();
  assert.equal(response.status, 200);
  const counts = body.counts;
  for (const key of ["all", "active", "inactive", "unassigned", "no-program"]) assert.equal(typeof counts[key], "number", key);
  assert.equal(counts.active + counts.inactive, counts.all);
  // Each count is what the list itself says for that status.
  for (const [key, status] of [["active", "active"], ["inactive", "inactive"], ["unassigned", "unassigned"], ["no-program", "no-program"]]) {
    const list = await jsonRequest(`/api/coordinator/students?limit=1&status=${status}`, { headers: authHeaders(coordinatorToken) });
    assert.equal(list.body.total, counts[key], key);
  }
  // The search narrows the counts as it narrows the list.
  const none = await get(`?q=${encodeURIComponent("no-such-student-" + Date.now())}`);
  assert.equal(none.body.counts.all, 0);
  // Coordinators only.
  assert.equal((await jsonRequest("/api/coordinator/students/counts", { headers: authHeaders(studentToken) })).response.status, 403);
});

test("the Concerns page's status tiles: one count for each status, for the same search as the list", async () => {
  const { response, body } = await jsonRequest("/api/coordinator/complaints/counts", { headers: authHeaders(coordinatorToken) });
  assert.equal(response.status, 200);
  const counts = body.counts;
  for (const key of ["all", "Pending", "In Review", "Resolved", "Dismissed"]) assert.equal(typeof counts[key], "number", key);
  for (const status of ["Pending", "In Review", "Resolved", "Dismissed"]) {
    const list = await jsonRequest(`/api/coordinator/complaints?limit=1&status=${encodeURIComponent(status)}`, { headers: authHeaders(coordinatorToken) });
    assert.equal(list.body.total, counts[status], status);
  }
  const none = await jsonRequest(`/api/coordinator/complaints/counts?q=${encodeURIComponent("no-such-concern-" + Date.now())}`, { headers: authHeaders(coordinatorToken) });
  assert.equal(none.body.counts.all, 0);
  assert.equal((await jsonRequest("/api/coordinator/complaints/counts", { headers: authHeaders(studentToken) })).response.status, 403);
});

/*
| Revisions, November 2026: the trainee's own record (routes/traineeRecord.ts,
| migration 073). The Student-Intern's Feedback Form, daily and monthly
| progress reports with events, and the narrative report's written parts.
| The trainee writes only their own; their supervisor and coordinators read.
*/

test("the trainee's feedback form (FM-AA-INT-20) is their own, rated 1 to 5, and submitted only when complete", async (t) => {
  const id = encodeURIComponent(student.student_id);
  const path = `/api/students/${id}/feedback-form`;
  const read = await jsonRequest(`/api/students/${id}/feedback-form`, { headers: authHeaders(studentToken) });
  assert.equal(read.response.status, 200);
  assert.equal(read.body.criteria.length, 7);
  assert.equal(read.body.scale[5], "Strongly Agree");
  // Only the trainee writes it, and only their own; no one else reads another's.
  assert.equal((await jsonRequest(path, { method: "PUT" })).response.status, 401);
  assert.equal((await jsonRequest(path, jsonBody(coordinatorToken, "PUT", { ratings: {} }))).response.status, 403);
  assert.equal((await jsonRequest("/api/students/SOMEONE-ELSE/feedback-form", jsonBody(studentToken, "PUT", { ratings: {} }))).response.status, 403);
  assert.equal((await jsonRequest("/api/students/SOMEONE-ELSE/feedback-form", { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest(path, { headers: authHeaders(coordinatorToken) })).response.status, 200);
  // What is checked before anything is saved.
  for (const bad of [{ ratings: { aligned: 6 } }, { ratings: { nothing: 3 } }, { ratings: { aligned: 2.5 } }, { ratings: {}, problems_met: "x".repeat(3001) }]) {
    assert.equal((await jsonRequest(path, jsonBody(studentToken, "PUT", bad))).response.status, 400, JSON.stringify(bad).slice(0, 60));
  }
  assert.equal((await jsonRequest(path, jsonBody(studentToken, "PUT", { ratings: { aligned: 5 }, submit: true }))).response.status, 400, "not every statement is rated");
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to save a form on a throwaway database");
    return;
  }
  const draft = await jsonRequest(path, jsonBody(studentToken, "PUT", { ratings: { aligned: 5, challenging: 4 }, problems_met: "  Slow internet in the office. " }));
  assert.equal(draft.response.status, 200);
  assert.equal(draft.body.form.problems_met, "Slow internet in the office.");
  const all = Object.fromEntries(read.body.criteria.map((criterion) => [criterion.key, 4]));
  const pool = localTestPool();
  const told = async () =>
    (
      await pool.query(`SELECT link FROM notifications WHERE coordinator_id IS NOT NULL AND entity_type = 'feedback_form' AND entity_id = $1`, [student.student_id])
    ).rows;
  try {
    const before = (await told()).length;
    const firstTime = !(await jsonRequest(path, { headers: authHeaders(studentToken) })).body.form?.submitted_at;
    const sent = await jsonRequest(path, jsonBody(studentToken, "PUT", { ratings: all, submit: true }));
    assert.equal(sent.response.status, 200);
    assert.ok(sent.body.form.submitted_at, "submitted once complete");
    // change1108: the first sending tells the coordinators, with the way to the student's Reports.
    const after = await told();
    if (firstTime) {
      assert.ok(after.length > before, "the coordinators are told");
      assert.ok(after.every((row) => row.link.endsWith("?tab=journals")), "it opens the student's Reports");
    }
    // Still editable after; the submission date stays, and no one is told again.
    const again = await jsonRequest(path, jsonBody(studentToken, "PUT", { ratings: { ...all, safety: 5 }, submit: true }));
    assert.equal(again.body.form.submitted_at, sent.body.form.submitted_at);
    assert.equal(again.body.form.ratings.safety, 5);
    assert.equal((await told()).length, after.length, "told once");
  } finally {
    await pool.end();
  }
});

test("daily and monthly progress reports and the narrative's parts: the trainee's own, checked, and readable by the coordinator", async (t) => {
  const id = encodeURIComponent(student.student_id);
  const day = "2020-01-08";
  const list = await jsonRequest(`/api/students/${id}/daily-reports?from=2020-01-01&to=2020-01-31`, { headers: authHeaders(studentToken) });
  assert.equal(list.response.status, 200);
  assert.ok(Array.isArray(list.body.reports));
  assert.ok(Array.isArray(list.body.closed_weeks));
  assert.equal((await jsonRequest(`/api/students/${id}/daily-reports`, { headers: authHeaders(coordinatorToken) })).response.status, 200);
  assert.equal((await jsonRequest("/api/students/SOMEONE-ELSE/daily-reports", { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest(`/api/students/${id}/daily-reports?from=2020-02-01&to=2020-01-01`, { headers: authHeaders(studentToken) })).response.status, 400);
  // Writing: only the trainee, a real day not in the future, and text within limits.
  assert.equal((await jsonRequest(`/api/students/${id}/daily-reports/${day}`, jsonBody(coordinatorToken, "PUT", { summary: "x" }))).response.status, 403);
  assert.equal((await jsonRequest(`/api/students/${id}/daily-reports/2020-02-30`, jsonBody(studentToken, "PUT", { summary: "x" }))).response.status, 400);
  assert.equal((await jsonRequest(`/api/students/${id}/daily-reports/2999-01-01`, jsonBody(studentToken, "PUT", { summary: "x" }))).response.status, 409);
  assert.equal((await jsonRequest(`/api/students/${id}/daily-reports/${day}`, jsonBody(studentToken, "PUT", { summary: "x".repeat(5001) }))).response.status, 400);
  assert.equal((await jsonRequest(`/api/students/${id}/daily-reports/${day}/entries`, jsonBody(studentToken, "POST", { title: "Event", happened_at: "25:00" }))).response.status, 400);
  assert.equal((await jsonRequest(`/api/students/${id}/report-entries/999999999`, jsonBody(studentToken, "PUT", { title: "x" }))).response.status, 404);
  assert.equal((await jsonRequest(`/api/students/${id}/report-entries/999999999`, { method: "DELETE", headers: authHeaders(studentToken) })).response.status, 404);
  assert.equal((await jsonRequest(`/api/students/${id}/monthly-reports`, { headers: authHeaders(studentToken) })).response.status, 200);
  assert.equal((await jsonRequest(`/api/students/${id}/monthly-reports/2020-13`, jsonBody(studentToken, "PUT", { summary: "x" }))).response.status, 400);
  assert.equal((await jsonRequest(`/api/students/${id}/monthly-reports/2999-01`, jsonBody(studentToken, "PUT", { summary: "x" }))).response.status, 409);
  const narrative = await jsonRequest(`/api/students/${id}/narrative`, { headers: authHeaders(studentToken) });
  assert.equal(narrative.response.status, 200);
  assert.ok(narrative.body.keys.includes("dedication"));
  assert.equal((await jsonRequest(`/api/students/${id}/narrative/not-a-part`, jsonBody(studentToken, "PUT", { text: "x" }))).response.status, 404);
  assert.equal((await jsonRequest(`/api/students/${id}/narrative/dedication`, jsonBody(coordinatorToken, "PUT", { text: "x" }))).response.status, 403);
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to write reports on a throwaway database");
    return;
  }
  const saved = await jsonRequest(`/api/students/${id}/daily-reports/${day}`, jsonBody(studentToken, "PUT", { summary: "Encoded index cards." }));
  assert.equal(saved.response.status, 200);
  assert.equal(saved.body.report.report_date, day);
  const added = await jsonRequest(`/api/students/${id}/daily-reports/${day}/entries`, jsonBody(studentToken, "POST", { title: "Library event", details: "Helped at registration.", happened_at: "14:30" }));
  assert.equal(added.response.status, 201);
  assert.equal(added.body.entry.happened_at, "14:30");
  assert.equal(added.body.entry.pictures, 0);
  const entryId = added.body.entry.id;
  const changed = await jsonRequest(`/api/students/${id}/report-entries/${entryId}`, jsonBody(studentToken, "PUT", { title: "Library event", details: "Registration and ushering." }));
  assert.equal(changed.body.entry.details, "Registration and ushering.");
  const month = await jsonRequest(`/api/students/${id}/daily-reports?from=2020-01-01&to=2020-01-31`, { headers: authHeaders(coordinatorToken) });
  const report = month.body.reports.find((item) => item.report_date === day);
  assert.equal(report.summary, "Encoded index cards.");
  assert.ok(report.entries.some((entry) => entry.id === entryId));
  assert.equal((await jsonRequest(`/api/students/${id}/report-entries/${entryId}`, { method: "DELETE", headers: authHeaders(studentToken) })).response.status, 200);
  const after = await jsonRequest(`/api/students/${id}/daily-reports?from=2020-01-01&to=2020-01-31`, { headers: authHeaders(studentToken) });
  assert.ok(!after.body.reports.find((item) => item.report_date === day).entries.some((entry) => entry.id === entryId), "a removed event is off the day");
  const monthly = await jsonRequest(`/api/students/${id}/monthly-reports/2020-01`, jsonBody(studentToken, "PUT", { summary: "A month at the library.", highlights: "The reading event." }));
  assert.equal(monthly.response.status, 200);
  assert.equal(monthly.body.month.month, "2020-01");
  const part = await jsonRequest(`/api/students/${id}/narrative/dedication`, jsonBody(studentToken, "PUT", { text: "To my family." }));
  assert.equal(part.response.status, 200);
  assert.equal(part.body.part.text, "To my family.");
  const read = await jsonRequest(`/api/students/${id}/narrative`, { headers: authHeaders(coordinatorToken) });
  assert.equal(read.body.parts.dedication.text, "To my family.");
  // change1108: a guided part keeps its form's fields beside the text; anything but an object is refused.
  const chart = { mode: "chart", people: [{ id: "p1", name: "Ana", position: "Director", parent: null }], photoId: null, note: "" };
  const guided = await jsonRequest(`/api/students/${id}/narrative/organizational_chart`, jsonBody(studentToken, "PUT", { text: "• Director — Ana", data: chart }));
  assert.equal(guided.response.status, 200);
  assert.deepEqual(guided.body.part.data, chart);
  const back = await jsonRequest(`/api/students/${id}/narrative`, { headers: authHeaders(studentToken) });
  assert.equal(back.body.parts.organizational_chart.data.people[0].position, "Director");
  assert.equal(back.body.parts.dedication.text, "To my family.", "the other parts are kept");
  for (const bad of [[1, 2], "fields", { big: "x".repeat(20001) }]) {
    assert.equal((await jsonRequest(`/api/students/${id}/narrative/title_page`, jsonBody(studentToken, "PUT", { text: "x", data: bad }))).response.status, 400, JSON.stringify(bad).slice(0, 30));
  }
});

test("a weighted form (FM-AA-INT-13) is checked when saved, and a final evaluation on it gets the OJT grade", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const supervisor = await supervisorSession();
  const pool = localTestPool();
  const formsBefore = (await pool.query(`SELECT id, is_active FROM evaluation_forms ORDER BY id`)).rows;
  const kept = (await pool.query(`SELECT * FROM final_evaluations WHERE student_id = $1`, [student.student_id])).rows[0];
  const systemToken = await systemCoordinatorToken();
  const save = (body) => jsonRequest("/api/coordinator/evaluation-form", jsonBody(systemToken, "PUT", body));
  const levels = ["One.", "Two.", "Three.", "Four.", "Five."];
  const weighted = (weights) => ({
    name: "Weighted test form",
    scale_max: 5,
    criteria: weights.map((weight, index) => ({ label: `Competency ${index + 1}`, description: "", weight, levels })),
  });
  try {
    // Weights add up to 100, or are left out altogether; one sentence per rating.
    assert.equal((await save(weighted([50, 40]))).response.status, 400, "adds up to 90");
    assert.equal((await save({ ...weighted([50, 50]), criteria: [{ label: "With", weight: 50 }, { label: "Without" }] })).response.status, 400, "only some weighted");
    assert.equal((await save({ ...weighted([50, 50]), criteria: [{ label: "Short", weight: 50, levels: ["One."] }, { label: "Other", weight: 50 }] })).response.status, 400, "too few sentences");
    assert.equal((await save(weighted([0, 100]))).response.status, 400, "a weight of 0");
    // The university's weights.
    const form = await save(weighted([10, 15, 10, 10, 20, 10, 15, 10]));
    assert.equal(form.response.status, 200, JSON.stringify(form.body));
    assert.equal(form.body.form.criteria[4].weight, 20);
    assert.deepEqual(form.body.form.criteria[0].levels, levels);

    // All 4 but the third (Conduct on the paper form), rated 5: 4.1 points and a grade of 91, as on the filled-in form.
    const id = encodeURIComponent(student.student_id);
    const ratings = Object.fromEntries(form.body.form.criteria.map((criterion, index) => [criterion.key, index === 2 ? 5 : 4]));
    const sent = await jsonRequest(`/api/final-evaluations/${id}`, jsonBody(supervisor.token, "PUT", {
      form_id: form.body.form.id,
      ratings,
      remarks: "Reliable and quick to learn.",
      outcome: { employ: true, terminated: [] },
    }));
    assert.ok([200, 201].includes(sent.response.status), JSON.stringify(sent.body));
    assert.equal(sent.body.evaluation.grade, 91);
    assert.equal(sent.body.evaluation.outcome.employ, true);
    assert.equal((await jsonRequest(`/api/final-evaluations/${id}`, jsonBody(supervisor.token, "PUT", {
      form_id: form.body.form.id, ratings, remarks: "Reliable and quick to learn.", outcome: { terminated: ["Not a reason on the form"] },
    }))).response.status, 400);
  } finally {
    await pool.query(`DELETE FROM final_evaluations WHERE student_id = $1`, [student.student_id]);
    if (kept) {
      await pool.query(
        `INSERT INTO final_evaluations (id, student_id, form_id, form_snapshot, supervisor_id, supervisor_name, ratings, average, remarks, submitted_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [kept.id, kept.student_id, kept.form_id, kept.form_snapshot, kept.supervisor_id, kept.supervisor_name, kept.ratings, kept.average, kept.remarks, kept.submitted_at, kept.updated_at]
      );
    }
    await pool.query(`DELETE FROM evaluation_forms WHERE id <> ALL($1::int[])`, [formsBefore.map((row) => row.id)]);
    for (const row of formsBefore) await pool.query(`UPDATE evaluation_forms SET is_active = $2 WHERE id = $1`, [row.id, row.is_active]);
  }
});

test("the album lists the trainee's own report photos and document files, leaving health certificates out", async () => {
  const id = encodeURIComponent(student.student_id);
  const album = await jsonRequest(`/api/students/${id}/album`, { headers: authHeaders(studentToken) });
  assert.equal(album.response.status, 200, JSON.stringify(album.body));
  assert.ok(Array.isArray(album.body.pictures));
  assert.ok(Array.isArray(album.body.documents));
  for (const doc of album.body.documents) assert.doesNotMatch(doc.title, /medical|psycholog/i);
  for (const picture of album.body.pictures) assert.ok(["report_entry", "journal", "attendance"].includes(picture.source));
  assert.equal((await jsonRequest("/api/students/SOMEONE-ELSE/album", { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest(`/api/students/${id}/album`, { headers: authHeaders(coordinatorToken) })).response.status, 200);
  assert.equal((await jsonRequest(`/api/students/${id}/album`)).response.status, 401);
});

/*
| Phase 0.1: no plain-text passwords
*/

test("a plain-text password can no longer sign in; db:hash-legacy-passwords hashes it and then it works", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  // The second starts like a bcrypt hash without being one: it is plain text too.
  const accounts = [`LegacyPlain${stamp}9`, `$2y-not-a-hash-${stamp}9`].map((plain, n) => ({
    id: `LEGACY-${stamp}-${n}`.toUpperCase(),
    email: `legacy${n}.${stamp}@demo.invalid`,
    plain,
  }));
  const run = (...args) => runBackendScript("hash-legacy-passwords.ts", ...args);
  const signIn = (account) =>
    jsonRequest("/api/login/student", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: account.email, password: account.plain }),
    });
  const stored = async (account) => (await pool.query(`SELECT password FROM students WHERE student_id = $1`, [account.id])).rows[0].password;
  const printsOnlyCounts = (output) => {
    for (const account of accounts) {
      for (const secret of [account.plain, account.email, account.id]) assert.ok(!output.includes(secret), "only counts are printed");
    }
  };
  for (const account of accounts) {
    await pool.query(
      `INSERT INTO students (student_id, email, password, name, is_active, campus_id) VALUES ($1, $2, $3, 'Legacy Trainee', TRUE, (SELECT id FROM campuses WHERE code = 'LN'))`,
      [account.id, account.email, account.plain]
    );
  }
  try {
    for (const account of accounts) {
      assert.equal((await signIn(account)).response.status, 401, "a stored plain-text value never matches");
    }

    const dry = run();
    assert.match(dry, /students: \d+ plain-text passwords/);
    printsOnlyCounts(dry);
    for (const account of accounts) assert.equal(await stored(account), account.plain, "a dry run writes nothing");

    const written = run("--confirm");
    assert.match(written, /students: \d+ of \d+ plain-text passwords hashed/);
    printsOnlyCounts(written);
    for (const account of accounts) {
      assert.match(await stored(account), /^\$2[aby]\$12\$/, "hashed with the server's 12 rounds");
      const after = await signIn(account);
      assert.equal(after.response.status, 200, JSON.stringify(after.body));
      assert.equal(typeof after.body.token, "string");
    }
    assert.match(run(), /Nothing to do|students: 0 plain-text passwords/);
  } finally {
    await pool.query(`DELETE FROM students WHERE student_id = ANY($1::varchar[])`, [accounts.map((account) => account.id)]);
    await pool.end();
  }
});

/*
| Phase 0.2: CORS fails closed in production
*/

test("CORS: production allows only FRONTEND_URL and CORS_ORIGINS, and refuses to start with neither; development allows every origin", () => {
  require("tsx/cjs");
  const { allowedOriginsFrom, requireCorsOrigins, NO_CORS_ORIGINS_MESSAGE } = require("../src/services/corsOrigins.ts");
  assert.deepEqual(
    allowedOriginsFrom({ FRONTEND_URL: " https://app.example.test/ ", CORS_ORIGINS: "https://a.example.test, ,https://b.example.test//" }),
    ["https://app.example.test", "https://a.example.test", "https://b.example.test"]
  );
  assert.deepEqual(requireCorsOrigins({ NODE_ENV: "production", FRONTEND_URL: "https://app.example.test" }), ["https://app.example.test"]);
  assert.deepEqual(requireCorsOrigins({ NODE_ENV: "production", CORS_ORIGINS: "https://a.example.test" }), ["https://a.example.test"]);
  assert.throws(() => requireCorsOrigins({ NODE_ENV: "production" }), { message: NO_CORS_ORIGINS_MESSAGE });
  assert.throws(() => requireCorsOrigins({ NODE_ENV: "production", FRONTEND_URL: " ", CORS_ORIGINS: " , " }), { message: NO_CORS_ORIGINS_MESSAGE });
  assert.equal(requireCorsOrigins({}), null, "development: every origin, as before");
  assert.equal(requireCorsOrigins({ NODE_ENV: "development", FRONTEND_URL: "https://app.example.test" }), null);
});

test("CORS: the server itself will not start in production without FRONTEND_URL or CORS_ORIGINS", () => {
  const { spawnSync } = require("node:child_process");
  const path = require("node:path");
  const run = spawnSync(process.execPath, [path.join(__dirname, "../node_modules/tsx/dist/cli.mjs"), path.join(__dirname, "../src/server.ts")], {
    cwd: path.join(__dirname, ".."),
    // Empty values, not missing ones, so backend/.env cannot fill them in.
    env: { ...process.env, NODE_ENV: "production", FRONTEND_URL: "", CORS_ORIGINS: "", PORT: "0" },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.notEqual(run.status, 0, "it exits instead of serving");
  assert.match(run.stderr, /FRONTEND_URL or CORS_ORIGINS must name the frontend's address/);
});

/*
| Phase 0.3: required hours by program
*/

test("required hours by program: seeded for BPA, BSIT and BSBA; a new or imported student without hours gets the program's, then 180; given hours win", async (t) => {
  if (needsWrites(t)) return;
  const stamp = String(Date.now()).slice(-7);
  const send = (method, path, payload) => jsonRequest(path, jsonBody(coordinatorToken, method, payload));
  const pool = localTestPool();
  const sid = (n) => `RH-${stamp}-${n}`;
  const made = { college: null, program: null };
  const hoursOf = async (id) => (await pool.query(`SELECT required_hours FROM students WHERE student_id = $1`, [id])).rows[0]?.required_hours;
  try {
    // Migration 077's values, by short code.
    const academics = await jsonRequest("/api/coordinator/academics", { headers: authHeaders(coordinatorToken) });
    assert.equal(academics.response.status, 200);
    const seeded = Object.fromEntries(academics.body.programs.map((row) => [row.short_code, row.required_hours]));
    assert.equal(seeded.BPA, 400);
    assert.equal(seeded.BSIT, 480);
    assert.equal(seeded.BSBA, 600);
    assert.equal(seeded.BSCS, null, "programs without known hours stay empty");

    const college = await send("POST", "/api/coordinator/colleges", { name: `Hours College ${stamp}` });
    made.college = college.body.college.id;
    for (const bad of [0, 5001, 1.5, "many"]) {
      const refused = await send("POST", "/api/coordinator/programs", { college_id: made.college, name: `Bad ${stamp}`, short_code: `BAD${stamp}`, required_hours: bad });
      assert.equal(refused.response.status, 400, `${bad} hours are refused`);
    }
    const program = await send("POST", "/api/coordinator/programs", { college_id: made.college, name: `BS Hours ${stamp}`, short_code: `BSH${stamp}`, required_hours: 321 });
    assert.equal(program.response.status, 201, JSON.stringify(program.body));
    made.program = program.body.program.id;
    assert.equal(program.body.program.required_hours, 321);
    const edited = await send("PUT", `/api/coordinator/programs/${made.program}`, { required_hours: 333 });
    assert.equal(edited.response.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.program.required_hours, 333);
    assert.equal((await send("PUT", `/api/coordinator/programs/${made.program}`, { name: `BS Hours ${stamp}` })).body.program.required_hours, 333, "a change that leaves the hours out keeps them");

    const create = (n, extra) =>
      send("POST", "/api/coordinator/students", { student_id: sid(n), email: `${sid(n).toLowerCase()}@demo.invalid`, password: "StartingPass123", name: `Hours Trainee ${n}`, ...extra });
    assert.equal((await create(1, { program_id: made.program })).response.status, 201);
    assert.equal(await hoursOf(sid(1)), 333, "no hours given: the program's");
    assert.equal((await create(2, { program_id: made.program, required_hours: 200 })).response.status, 201);
    assert.equal(await hoursOf(sid(2)), 200, "given hours win");
    assert.equal((await create(3, { program: `bsh${stamp}`, required_hours: "" })).response.status, 201);
    assert.equal(await hoursOf(sid(3)), 333, "a program typed as its short code counts too");
    assert.equal((await create(4, {})).response.status, 201);
    assert.equal(await hoursOf(sid(4)), 180, "no program: 180, as before");
    assert.equal((await create(5, { program: "Not A Listed Program" })).response.status, 201);
    assert.equal(await hoursOf(sid(5)), 180, "a program only as text: 180");
    for (const bad of [0.4, 1.5, "  12a", true]) {
      assert.equal((await create(`bad-${String(bad).length}`, { program_id: made.program, required_hours: bad })).response.status, 400, `${bad} hours are refused`);
    }
    assert.equal((await create(12, { program_id: made.program, required_hours: "   " })).response.status, 201, "blank hours are empty hours");
    assert.equal(await hoursOf(sid(12)), 333);
    assert.equal((await send("PUT", `/api/coordinator/students/${encodeURIComponent(sid(2))}`, { required_hours: 2.5 })).response.status, 400, "an edit takes whole hours too");
    assert.equal((await send("PUT", `/api/coordinator/programs/${made.program}`, { required_hours: true })).response.status, 400, "true is not hours");

    const rows = [
      { student_id: sid(6), name: "Imported Six", email: `${sid(6).toLowerCase()}@demo.invalid`, program: `BSH${stamp}` },
      { student_id: sid(7), name: "Imported Seven", email: `${sid(7).toLowerCase()}@demo.invalid`, program: `BSH${stamp}`, required_hours: "250" },
      { student_id: sid(8), name: "Imported Eight", email: `${sid(8).toLowerCase()}@demo.invalid`, required_hours: "" },
      { student_id: sid(9), name: "Imported Nine", email: `${sid(9).toLowerCase()}@demo.invalid`, program: "BSIT" },
      { student_id: sid(10), name: "Imported Ten", email: `${sid(10).toLowerCase()}@demo.invalid`, program: `BSH${stamp}`, required_hours: "0" },
      { student_id: sid(13), name: "Imported Thirteen", email: `${sid(13).toLowerCase()}@demo.invalid`, program: `BSH${stamp}`, required_hours: "0.4" },
    ];
    const dry = await send("POST", "/api/coordinator/students/import", { students: rows, dry_run: true });
    assert.equal(dry.response.status, 200, JSON.stringify(dry.body));
    const imported = await send("POST", "/api/coordinator/students/import", { students: rows });
    assert.equal(imported.response.status, 201, JSON.stringify(imported.body));
    const status = Object.fromEntries(imported.body.results.map((row) => [row.student_id, row.status]));
    assert.equal(status[sid(10)], "error", "0 hours are still refused");
    assert.equal(status[sid(13)], "error", "0.4 hours are refused, not rounded to 0");
    assert.equal(await hoursOf(sid(6)), 333, "import without hours: the program's");
    assert.equal(await hoursOf(sid(7)), 250, "import with hours: those");
    assert.equal(await hoursOf(sid(8)), 180, "import with no program: 180");
    assert.equal(await hoursOf(sid(9)), 480, "import into a seeded program: its hours");

    // Changing a program's hours leaves its students as they are.
    await send("PUT", `/api/coordinator/programs/${made.program}`, { required_hours: null });
    assert.equal(await hoursOf(sid(1)), 333);
    assert.equal((await create(11, { program_id: made.program })).response.status, 201);
    assert.equal(await hoursOf(sid(11)), 180, "a program with its hours cleared: 180");
  } finally {
    await pool.query(`DELETE FROM notifications WHERE student_id LIKE $1`, [`RH-${stamp}-%`]);
    await pool.query(`DELETE FROM students WHERE student_id LIKE $1`, [`RH-${stamp}-%`]);
    if (made.program) await pool.query(`DELETE FROM programs WHERE id = $1`, [made.program]);
    if (made.college) await pool.query(`DELETE FROM colleges WHERE id = $1`, [made.college]);
    await pool.end();
  }
});

/*
| Phase 0.5: demo data that looks like PSU Lingayen
*/

test("the demo seed adds PSU Lingayen agencies and fictional trainees, all @demo.invalid, without touching the demo accounts", async (t) => {
  if (!process.env.DATABASE_PUBLIC_URL) return t.skip("needs the local database the seed filled");
  const pool = localTestPool();
  try {
    const agencies = (await pool.query(
      `SELECT name, slots, moa_start, moa_expiry FROM companies WHERE contact_email = 'ojt-focal@demo.invalid' ORDER BY name`
    )).rows;
    assert.equal(agencies.length, 5, "five agencies");
    assert.ok(agencies.some((row) => row.name === "Provincial Government of Pangasinan"));
    assert.ok(agencies.every((row) => row.slots > 0 && row.moa_start && row.moa_expiry));

    const trainees = (await pool.query(
      `SELECT s.student_id, s.email, s.required_hours, p.short_code, p.required_hours AS program_hours
       FROM students s LEFT JOIN programs p ON p.id = s.program_id
       WHERE s.student_id LIKE 'DEMO-STU-01%' ORDER BY s.student_id`
    )).rows;
    assert.equal(trainees.length, 6);
    assert.deepEqual([...new Set(trainees.map((row) => row.short_code))].sort(), ["BPA", "BSBA", "BSIT"]);
    for (const row of trainees) {
      assert.match(row.email, /@demo\.invalid$/, "a made-up address that can never receive mail");
      assert.equal(row.required_hours, row.program_hours, `${row.student_id} has the program's hours`);
    }
    const supervisors = (await pool.query(`SELECT email FROM supervisors WHERE supervisor_id LIKE 'DEMO-SUP-01%'`)).rows;
    assert.equal(supervisors.length, 5);
    assert.ok(supervisors.every((row) => /@demo\.invalid$/.test(row.email)));

    const states = (await pool.query(
      `SELECT DISTINCT status, time_out IS NULL AS open FROM attendance WHERE student_id LIKE 'DEMO-STU-01%'`
    )).rows;
    for (const wanted of ["Verified", "Pending", "Rejected"]) assert.ok(states.some((row) => row.status === wanted), `a ${wanted} day`);
    assert.ok(states.some((row) => row.open), "a day with no time-out");
    assert.ok((await pool.query(`SELECT 1 FROM documents WHERE student_id LIKE 'DEMO-STU-01%' AND status = 'Pending'`)).rows.length >= 1, "a document waiting");
    assert.ok((await pool.query(`SELECT 1 FROM journals WHERE student_id LIKE 'DEMO-STU-01%' AND status = 'Submitted'`)).rows.length >= 1, "a weekly report waiting");

    // The demo accounts the other tests use are as they were.
    // (Other journeys add interns to the demo supervisor, so their number is not checked here.)
    assert.equal((await pool.query(`SELECT 1 FROM students WHERE student_id LIKE 'DEMO-STU-01%' AND supervisor_id = 'DEMO-SUP-0001'`)).rows.length, 0, "no new trainee goes to the demo supervisor");
    assert.equal((await pool.query(`SELECT 1 FROM students WHERE student_id IN ('DEMO-STU-0001', 'DEMO-STU-0002') AND supervisor_id = 'DEMO-SUP-0001'`)).rows.length, 2);
    const agencySupervisor = await login("supervisor", "demo-sup-0105@demo.invalid", "SupervisorDemo123!");
    assert.equal(agencySupervisor.supervisor.supervisor_id, "DEMO-SUP-0105");
  } finally {
    await pool.end();
  }
});

/*
| Phase 1.1: the requirements pack, targeting by sex, restricted documents
*/

test("requirements pack: seeded and targeted by program and by sex; restricted files are never a supervisor's, and every opening is audited", async (t) => {
  if (needsWrites(t)) return;
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const sid = `PACK-${stamp}`.toUpperCase();
  const email = `pack.${stamp}@demo.invalid`;
  const supervisor = await supervisorSession();
  const supervisorId = String(supervisor.supervisor.supervisor_id);
  const bshm = (await pool.query(`SELECT id FROM programs WHERE short_code = 'BSHM'`)).rows[0].id;
  const bsit = (await pool.query(`SELECT id FROM programs WHERE short_code = 'BSIT'`)).rows[0].id;
  const pdf = Buffer.from("%PDF-1.4\n%%EOF\n");
  const made = { documents: [] };
  await pool.query(
    `INSERT INTO students (student_id, email, password, name, is_active, supervisor_id, program_id, campus_id) VALUES ($1, $2, $3, 'Pack Trainee', TRUE, $4, $5, (SELECT id FROM campuses WHERE code = 'LN'))`,
    [sid, email, await bcrypt.hash("PackTrainee123!", 4), supervisorId, bsit]
  );
  try {
    const me = await login("student", email, "PackTrainee123!");
    const mine = async () =>
      (await jsonRequest("/api/ojt-requirements", { headers: authHeaders(me.token) })).body.requirements.map((row) => row.name);

    // The pack is there, needed before deployment; the old generic item is retired.
    const pack = (await pool.query(
      `SELECT name, category, restricted, pre_deployment, reviewer_role, is_active FROM ojt_requirements
       WHERE name IN ('Medical examination', 'Urinalysis', 'Chest X-ray', 'CBC', 'Pregnancy test', 'Anti-hepatitis vaccination',
                      'NBI clearance', 'Police clearance', 'Barangay clearance', 'Certification of Units Earned', 'Medical')`
    )).rows;
    const by = Object.fromEntries(pack.map((row) => [row.name, row]));
    assert.equal(pack.length, 11);
    for (const name of ["Chest X-ray", "NBI clearance", "Pregnancy test"]) {
      assert.equal(by[name].restricted, true, `${name} is restricted`);
      assert.equal(by[name].pre_deployment, true);
      assert.equal(by[name].reviewer_role, "coordinator", "a restricted item is the coordinator's to review");
    }
    assert.equal(by["Certification of Units Earned"].category, "academic");
    assert.equal(by["Certification of Units Earned"].restricted, false);
    assert.equal(by.Medical.is_active, false, "the old generic Medical item is inactive, not deleted");

    // By sex: not given, male, female.
    const personal = (body, token = me.token, id = sid) => jsonRequest(`/api/students/${encodeURIComponent(id)}/personal`, jsonBody(token, "PUT", body));
    assert.ok(!(await mine()).includes("Pregnancy test"), "not asked when sex is not given");
    assert.equal((await personal({ sex: "male" })).response.status, 200);
    assert.ok(!(await mine()).includes("Pregnancy test"), "not asked of a male student");
    assert.equal((await personal({ sex: "female" })).response.status, 200);
    assert.ok((await mine()).includes("Pregnancy test"), "asked of a female student");
    assert.ok((await mine()).includes("Chest X-ray"), "the rest of the pack is asked of everyone");

    // By program: anti-hepatitis for the food-related programs only.
    assert.ok(!(await mine()).includes("Anti-hepatitis vaccination"), "not asked of BSIT");
    await pool.query(`UPDATE students SET program_id = $2 WHERE student_id = $1`, [sid, bshm]);
    assert.ok((await mine()).includes("Anti-hepatitis vaccination"), "asked of BSHM");

    // The details route: own only, numbers checked in form and stored one way.
    assert.equal((await personal({ sex: "other" })).response.status, 400);
    assert.equal((await personal({ sss_number: "12345" })).response.status, 400);
    assert.equal((await personal({ pagibig_number: "1234-5678-901" })).response.status, 400);
    const numbers = await personal({ sss_number: "3456789012", pagibig_number: "1234 5678 9012" });
    assert.equal(numbers.response.status, 200, JSON.stringify(numbers.body));
    assert.equal(numbers.body.personal.sss_number, "34-5678901-2");
    assert.equal(numbers.body.personal.pagibig_number, "1234-5678-9012");
    assert.equal(numbers.body.personal.sex, "female", "a field left out is kept");
    assert.equal((await personal({ sex: "female" }, studentToken, sid)).response.status, 403, "another student cannot");
    const profile = await jsonRequest(`/api/students/${encodeURIComponent(sid)}/profile`, { headers: authHeaders(me.token) });
    assert.equal(profile.body.student.sss_number, "34-5678901-2");
    let detailsAudit;
    for (let i = 0; i < 20 && !detailsAudit; i += 1) {
      detailsAudit = (await pool.query(`SELECT details FROM audit_log WHERE action = 'student.personal_details' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [sid])).rows[0];
      if (!detailsAudit) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(detailsAudit, "the change is audited");
    assert.ok(!JSON.stringify(detailsAudit.details).includes("5678901"), "by field name, never the value");

    // A restricted upload goes to the coordinator.
    const upload = async (docType) => {
      const form = new FormData();
      form.append("doc_type", docType);
      form.append("file", new Blob([pdf], { type: "application/pdf" }), "result.pdf");
      const response = await fetch(new URL("/api/documents", apiBaseUrl), { method: "POST", headers: authHeaders(me.token), body: form });
      const body = await response.json();
      assert.equal(response.status, 201, JSON.stringify(body));
      const id = body.document?.id ?? body.id;
      made.documents.push(id);
      return id;
    };
    const xray = await upload("Chest X-ray");

    // The supervisor: not in the list, not openable, not among the requirement names.
    const supervisorDocs = await jsonRequest("/api/documents/supervisor", { headers: authHeaders(supervisor.token) });
    assert.ok(!supervisorDocs.body.documents.some((row) => row.id === xray), "not in the supervisor's documents");
    assert.equal((await jsonRequest(`/api/documents/${xray}/file`, { headers: authHeaders(supervisor.token) })).response.status, 404);
    const supervisorNames = (await jsonRequest("/api/ojt-requirements", { headers: authHeaders(supervisor.token) })).body.requirements.map((row) => row.name);
    assert.ok(!supervisorNames.includes("Chest X-ray") && !supervisorNames.includes("Pregnancy test"), "a supervisor is not told of restricted items");
    const album = await jsonRequest(`/api/students/${encodeURIComponent(sid)}/album`, { headers: authHeaders(me.token) });
    assert.ok(!album.body.documents.some((row) => row.id === xray), "not in the album, even the student's own");
    // A supervisor cannot be made its reviewer.
    const xrayId = (await pool.query(`SELECT id FROM ojt_requirements WHERE name = 'Chest X-ray'`)).rows[0].id;
    // (Chest X-ray is asked of every program: only staff who cover every campus change it, Plan B Task 10 fix round 1.)
    assert.equal((await jsonRequest(`/api/coordinator/requirements/${xrayId}/deliverable`, jsonBody(coordinatorToken, "PUT", { reviewer_role: "supervisor" }))).response.status, 403);
    assert.equal((await jsonRequest(`/api/coordinator/requirements/${xrayId}/deliverable`, jsonBody(await systemCoordinatorToken(), "PUT", { reviewer_role: "supervisor" }))).response.status, 400);

    // Every opening is audited, by the student and the coordinator, each time.
    const opened = async () => Number((await pool.query(`SELECT COUNT(*) FROM audit_log WHERE action = 'document.view_restricted' AND entity_id = $1`, [String(xray)])).rows[0].count);
    assert.equal((await fetch(new URL(`/api/documents/${xray}/file`, apiBaseUrl), { headers: authHeaders(me.token) })).status, 200);
    assert.equal((await fetch(new URL(`/api/documents/${xray}/file`, apiBaseUrl), { headers: authHeaders(coordinatorToken) })).status, 200);
    assert.equal((await fetch(new URL(`/api/documents/${xray}/file`, apiBaseUrl), { headers: authHeaders(coordinatorToken) })).status, 200);
    // The row is written after the answer; give it a moment.
    for (let i = 0; i < 20 && (await opened()) < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await opened(), 3, "each opening, by anyone, is one audit row");

    // The ZIP leaves restricted files out unless asked for them.
    const zip = (extra) => fetch(new URL(`/api/coordinator/documents/zip?doc_type=${encodeURIComponent("Chest X-ray")}${extra}`, apiBaseUrl), { headers: authHeaders(coordinatorToken) });
    const without = await zip("");
    assert.equal(without.status, 404, "no file matches without include_restricted");
    await without.arrayBuffer();
    const withRestricted = await zip("&include_restricted=1");
    assert.equal(withRestricted.status, 200);
    await withRestricted.arrayBuffer();
  } finally {
    for (const id of made.documents) await pool.query(`DELETE FROM documents WHERE id = $1`, [id]);
    await pool.query(`DELETE FROM notifications WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM upload_ledger WHERE account_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.end();
  }
});

/*
| Phase 1.2: eligibility, clearance for deployment, and the deployment gate
*/

test("deployment gate: off changes nothing; on, an uncleared student is refused on every time-in path; clearing (or clearing anyway, with a reason) lets them in", async (t) => {
  if (needsWrites(t)) return;
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const sids = [`GATE-${stamp}-A`.toUpperCase(), `GATE-${stamp}-B`.toUpperCase(), `GATE-${stamp}-C`.toUpperCase()];
  const supervisor = await supervisorSession();
  const supervisorId = String(supervisor.supervisor.supervisor_id);
  const gate = (value) => jsonRequest("/api/coordinator/ojt-settings/deployment_gate_enabled", jsonBody(coordinatorToken, "PUT", { value }));
  for (const [index, sid] of sids.entries()) {
    await pool.query(
      `INSERT INTO students (student_id, email, password, name, is_active, supervisor_id, company, campus_id) VALUES ($1, $2, $3, $4, TRUE, $5, $6, (SELECT id FROM campuses WHERE code = 'LN'))`,
      [sid, `${sid.toLowerCase()}@demo.invalid`, await bcrypt.hash("GateTrainee123!", 4), `Gate Trainee ${index}`, supervisorId, index === 2 ? null : "Demo Agency"]
    );
  }
  try {
    const me = await login("student", `${sids[0].toLowerCase()}@demo.invalid`, "GateTrainee123!");
    const challenge = () => jsonRequest("/api/attendance/liveness-challenge", jsonBody(me.token, "POST", {}));
    const photoForm = (fields) => {
      const form = new FormData();
      for (const [key, value] of Object.entries(fields)) form.set(key, value);
      form.set("image", new Blob([sampleFiles.jpg], { type: "image/jpeg" }), "in.jpg");
      return form;
    };
    const timeIn = () => jsonRequest("/api/attendance", { method: "POST", headers: authHeaders(me.token), body: photoForm({ student_id: sids[0] }) });
    const offline = () =>
      jsonRequest("/api/attendance/offline-time-in", jsonBody(me.token, "POST", {
        occurred_at: new Date(Date.now() - 60_000).toISOString(), client_request_id: `gate-${stamp}`, client_sent_at: new Date().toISOString(),
      }));
    const recorded = () =>
      jsonRequest("/api/supervisor/attendance/record", { method: "POST", headers: authHeaders(supervisor.token), body: photoForm({ student_id: sids[0], reason: "Camera not working" }) });
    const vouchers = () => jsonRequest("/api/attendance/offline-vouchers", jsonBody(me.token, "POST", { key_id: "none", client_sent_at: new Date().toISOString() }));

    // Off by default: nothing is refused for clearance.
    const settings = await jsonRequest("/api/coordinator/ojt-settings", { headers: authHeaders(coordinatorToken) });
    assert.equal(settings.body.settings.deployment_gate_enabled, false, "the gate starts off");
    assert.equal((await challenge()).response.status, 200, "with the gate off an uncleared student gets a camera check");
    assert.notEqual((await vouchers()).body.code, "NOT_CLEARED");

    // Who may change it, and what it takes.
    assert.equal((await jsonRequest("/api/coordinator/ojt-settings/deployment_gate_enabled", jsonBody(studentToken, "PUT", { value: true }))).response.status, 403);
    assert.equal((await jsonRequest("/api/coordinator/ojt-settings/deployment_gate_enabled", jsonBody(supervisor.token, "PUT", { value: true }))).response.status, 403);
    assert.equal((await gate("yes")).response.status, 400);
    assert.equal((await jsonRequest("/api/coordinator/ojt-settings/no_such_rule", jsonBody(coordinatorToken, "PUT", { value: true }))).response.status, 404);
    const on = await gate(true);
    assert.equal(on.response.status, 200, JSON.stringify(on.body));
    assert.deepEqual([on.body.old, on.body.value], [false, true]);

    // On: every path refuses with what is missing.
    for (const [name, call] of [["camera check", challenge], ["time-in", timeIn], ["offline time-in", offline], ["vouchers", vouchers]]) {
      const answer = await call();
      assert.equal(answer.response.status, 403, `${name}: ${JSON.stringify(answer.body)}`);
      assert.equal(answer.body.code, "NOT_CLEARED", name);
      assert.ok(answer.body.missing.includes("Academic eligibility"), `${name} lists what is missing`);
      assert.ok(answer.body.missing.includes("Chest X-ray"), `${name} names the requirements`);
    }
    assert.match((await timeIn()).body.message, /^Not cleared for deployment yet: .*Chest X-ray.*\. Your coordinator clears you once these are approved\.$/);
    // The supervisor is refused too, but never told which (restricted) items are missing.
    const bySupervisor = await recorded();
    assert.equal(bySupervisor.response.status, 403, JSON.stringify(bySupervisor.body));
    assert.equal(bySupervisor.body.code, "NOT_CLEARED");
    assert.equal(bySupervisor.body.missing, undefined, "no list of what is missing for the supervisor");
    assert.doesNotMatch(JSON.stringify(bySupervisor.body), /X-ray|Pregnancy|NBI|Medical|Eligibility/i);

    // The student's own card.
    const own = await jsonRequest(`/api/students/${sids[0]}/clearance`, { headers: authHeaders(me.token) });
    assert.equal(own.response.status, 200);
    assert.equal(own.body.gate_enabled, true);
    assert.equal(own.body.cleared, false);
    assert.ok(own.body.items.some((item) => item.name === "Chest X-ray" && item.state === "missing"));
    assert.equal((await jsonRequest(`/api/students/${sids[1]}/clearance`, { headers: authHeaders(me.token) })).response.status, 403, "only their own");

    // The board, coordinator only.
    assert.equal((await jsonRequest("/api/coordinator/clearance", { headers: authHeaders(studentToken) })).response.status, 403);
    assert.equal((await jsonRequest("/api/coordinator/clearance", { headers: authHeaders(supervisor.token) })).response.status, 403);
    const board = await jsonRequest("/api/coordinator/clearance", { headers: authHeaders(coordinatorToken) });
    assert.equal(board.response.status, 200);
    const rowA = board.body.students.find((row) => row.student_id === sids[0]);
    assert.equal(rowA.ready, false);
    const rowC = board.body.students.find((row) => row.student_id === sids[2]);
    assert.ok(rowC.missing.includes("Company assignment"), "no company is missing too");

    // Eligibility.
    const eligibility = (sid, body) => jsonRequest(`/api/coordinator/students/${sid}/eligibility`, jsonBody(coordinatorToken, "PUT", body));
    assert.equal((await eligibility(sids[0], { status: "deficient" })).response.status, 400, "deficient needs a note");
    assert.equal((await eligibility(sids[0], { status: "maybe" })).response.status, 400);
    assert.equal((await eligibility("NOBODY-AT-ALL", { status: "eligible" })).response.status, 404);
    assert.equal((await eligibility(sids[0], { status: "eligible" })).response.status, 200);

    // Not ready: clearing needs a reason of 10 or more characters.
    const clear = (sid, body = {}) => jsonRequest(`/api/coordinator/students/${sid}/clearance`, jsonBody(coordinatorToken, "POST", body));
    const refused = await clear(sids[0]);
    assert.equal(refused.response.status, 400);
    assert.equal(refused.body.code, "NOT_READY");
    assert.ok(!refused.body.missing.includes("Academic eligibility"), "eligibility is no longer missing");
    assert.equal((await clear(sids[0], { override_reason: "too short" })).response.status, 400);
    const anyway = await clear(sids[0], { override_reason: "Medical results are with the clinic; cleared for orientation week." });
    assert.equal(anyway.response.status, 200, JSON.stringify(anyway.body));
    assert.equal(anyway.body.override, true);
    assert.equal((await clear(sids[0], { override_reason: "Medical results are with the clinic again." })).response.status, 409, "already cleared");
    let overrideAudit;
    for (let i = 0; i < 20 && !overrideAudit; i += 1) {
      overrideAudit = (await pool.query(`SELECT details FROM audit_log WHERE action = 'student.clear_override' AND entity_id = $1`, [sids[0]])).rows[0];
      if (!overrideAudit) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(overrideAudit, "an override is audited");
    assert.match(overrideAudit.details.override_reason, /with the clinic/);
    assert.ok(overrideAudit.details.missing.includes("Chest X-ray"), "with what was missing");

    // Cleared: the camera check is given again.
    assert.equal((await challenge()).response.status, 200, "a cleared student gets the camera check");
    const ownAfter = await jsonRequest(`/api/students/${sids[0]}/clearance`, { headers: authHeaders(me.token) });
    assert.equal(ownAfter.body.cleared, true);

    // Ready: eligible, every applicable item approved, a company. Then a plain clear, in bulk.
    await eligibility(sids[1], { status: "eligible" });
    const items = (await pool.query(
      `SELECT r.name FROM ojt_requirements r JOIN students s ON s.student_id = $1
       WHERE r.is_active AND r.pre_deployment AND (COALESCE(jsonb_array_length(r.applies_to->'sex'), 0) = 0)
         AND (COALESCE(jsonb_array_length(r.applies_to->'program_ids'), 0) = 0)`,
      [sids[1]]
    )).rows.map((row) => row.name);
    for (const name of items) {
      await pool.query(
        `INSERT INTO documents (student_id, doc_type, original_filename, file_path, mime_type, size_bytes, status) VALUES ($1, $2, 'x.pdf', $3, 'application/pdf', 1, 'Approved')`,
        [sids[1], name, `gate-${stamp}-${name.replace(/\W/g, "")}.pdf`]
      );
    }
    const bulk = await jsonRequest("/api/coordinator/clearance/bulk", jsonBody(coordinatorToken, "POST", { student_ids: [sids[1], sids[2], "NOBODY-AT-ALL"] }));
    assert.equal(bulk.response.status, 200, JSON.stringify(bulk.body));
    const status = Object.fromEntries(bulk.body.results.map((row) => [row.student_id, row.status]));
    assert.equal(status[sids[1]], "cleared", "a ready student is cleared");
    assert.equal(status[sids[2]], "not_ready", "bulk never overrides");
    assert.equal(status["NOBODY-AT-ALL"], "missing");
    assert.equal((await jsonRequest("/api/coordinator/clearance/bulk", jsonBody(coordinatorToken, "POST", { student_ids: [] }))).response.status, 400);

    // Taken back: refused again.
    assert.equal((await jsonRequest(`/api/coordinator/students/${sids[0]}/clearance`, jsonBody(coordinatorToken, "DELETE", {}))).response.status, 200);
    assert.equal((await challenge()).response.status, 403, "after the clearance is taken back");
    assert.equal((await jsonRequest(`/api/coordinator/students/${sids[0]}/clearance`, jsonBody(coordinatorToken, "DELETE", {}))).response.status, 404);

    // The change of the rule is audited with the old and the new value.
    const settingAudit = (await pool.query(`SELECT details FROM audit_log WHERE action = 'setting.change' AND entity_id = 'deployment_gate_enabled' ORDER BY id DESC LIMIT 1`)).rows[0];
    assert.deepEqual([settingAudit.details.old, settingAudit.details.new], [false, true]);
  } finally {
    await pool.query(`UPDATE ojt_settings SET value = 'false' WHERE key = 'deployment_gate_enabled'`);
    await pool.query(`DELETE FROM documents WHERE student_id = ANY($1::varchar[])`, [sids]);
    await pool.query(`DELETE FROM attendance WHERE student_id = ANY($1::varchar[])`, [sids]);
    await pool.query(`DELETE FROM notifications WHERE student_id = ANY($1::varchar[])`, [sids]);
    await pool.query(`DELETE FROM students WHERE student_id = ANY($1::varchar[])`, [sids]);
    await pool.end();
  }
});

/*
| Phase 1.6: the OJT Director's account, coordinator scopes, and the office's powers
*/

test("the OJT Director signs in, is locked out after repeated wrong passwords, changes their password, and has routes no one else may use", async (t) => {
  if (needsWrites(t)) return;
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const id = `DIR-T-${stamp}`.toUpperCase();
  const email = `director.${stamp}@demo.invalid`;
  const password = "DirectorPass123";
  await pool.query(
    `INSERT INTO directors (director_id, email, password, name, must_change_password) VALUES ($1, $2, $3, 'Test Director', FALSE)`,
    [id, email, await bcrypt.hash(password, 4)]
  );
  try {
    const signIn = (pass, who = email) =>
      jsonRequest("/api/login/director", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: who, password: pass }) });
    const ok = await signIn(password);
    assert.equal(ok.response.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.director.director_id, id);
    assert.equal(Object.hasOwn(ok.body.director, "password"), false, "the stored password is never sent");
    assert.equal((await signIn("WrongPass12345")).response.status, 401);
    assert.match((await signIn("WrongPass12345")).body.message, /Invalid director email or password/);
    // A coordinator's password does not open the Director's door.
    assert.equal((await signIn(coordinatorPassword, coordinatorEmail)).response.status, 401);

    const token = ok.body.token;
    // Its own routes, and no one else's.
    assert.equal((await jsonRequest(`/api/directors/${id}/profile`, { headers: authHeaders(token) })).response.status, 200);
    assert.equal((await jsonRequest(`/api/notifications/director/${id}`, { headers: authHeaders(token) })).response.status, 200);
    assert.equal((await jsonRequest("/api/director/overview", { headers: authHeaders(token) })).response.status, 200);
    const supervisor = await supervisorSession();
    for (const [who, other] of [["student", studentToken], ["supervisor", supervisor.token], ["coordinator", coordinatorToken]]) {
      for (const path of ["/api/director/overview", "/api/director/coordinators", "/api/director/htes", `/api/directors/${id}/profile`, `/api/notifications/director/${id}`]) {
        assert.equal((await jsonRequest(path, { headers: authHeaders(other) })).response.status, 403, `${who}: ${path}`);
      }
      assert.equal(
        (await jsonRequest("/api/director/coordinators/COORD-0001/scopes", jsonBody(other, "PUT", { college_ids: [] }))).response.status,
        403,
        `${who} cannot set a scope`
      );
    }
    // The Director cannot use the coordinators' own pages.
    assert.equal((await jsonRequest("/api/coordinator/students", { headers: authHeaders(token) })).response.status, 403);

    // The overview: the campus and each college.
    const overview = await jsonRequest("/api/director/overview", { headers: authHeaders(token) });
    assert.equal(typeof overview.body.campus.interns, "number");
    assert.ok(Array.isArray(overview.body.colleges) && overview.body.colleges.length > 0);
    for (const row of overview.body.colleges) assert.equal(row.on_track + row.at_risk, row.interns);

    // Password change: the current one first, then other sessions end.
    const change = (body, tok = token) => jsonRequest(`/api/directors/${id}/password`, jsonBody(tok, "PUT", body));
    assert.equal((await change({ current_password: "WrongPass12345", new_password: "NewDirectorPass456" })).response.status, 401);
    assert.equal((await change({ current_password: password, new_password: "short" })).response.status, 400);
    const changed = await change({ current_password: password, new_password: "NewDirectorPass456" });
    assert.equal(changed.response.status, 200, JSON.stringify(changed.body));
    assert.equal((await jsonRequest(`/api/directors/${id}/profile`, { headers: authHeaders(token) })).response.status, 403, "the old session has ended");
    assert.equal((await jsonRequest(`/api/directors/${id}/profile`, { headers: authHeaders(changed.body.token) })).response.status, 200);
    assert.equal((await signIn("NewDirectorPass456")).response.status, 200);

    // Lockout: after five wrong passwords the right one waits too.
    for (let i = 0; i < 5; i += 1) await signIn("WrongPass12345");
    assert.equal((await signIn("NewDirectorPass456")).response.status, 429, "locked out");
  } finally {
    await pool.query(`DELETE FROM login_attempts`);
    await pool.query(`DELETE FROM directors WHERE director_id = $1`, [id]);
    await pool.end();
  }
});

test("the Director's agencies: listed with what approving needs; the Director approves a private one only after a passed screening, and suspends it; no one else reads the list", async (t) => {
  if (needsWrites(t)) return;
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const directorId = `HTE-D-${stamp}`.toUpperCase();
  const email = `${directorId.toLowerCase()}@demo.invalid`;
  await pool.query(
    `INSERT INTO directors (director_id, email, password, name, must_change_password) VALUES ($1, $2, $3, 'Agency Director', FALSE)`,
    [directorId, email, await bcrypt.hash("AgencyDirector123", 4)]
  );
  // A Director sees the agencies through a system grant (services/staffAccounts.ts gives every new Director one).
  await pool.query(
    `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
     VALUES ('director', $1, 'director', 'system', NULL, 'api.test', 'test fixture')`,
    [directorId]
  );
  const companyId = (await pool.query(
    `INSERT INTO companies (name, hte_type, status, slots) VALUES ($1, 'private', 'screening', 3) RETURNING id`,
    [`Agency Director Co ${stamp}`]
  )).rows[0].id;
  try {
    const director = (await jsonRequest("/api/login/director", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: "AgencyDirector123" }) })).body.token;
    const listed = async () => (await jsonRequest("/api/director/htes", { headers: authHeaders(director) })).body.companies.find((row) => row.id === companyId);

    const supervisor = await supervisorSession();
    for (const [who, other] of [["student", studentToken], ["supervisor", supervisor.token], ["coordinator", coordinatorToken]]) {
      assert.equal((await jsonRequest("/api/director/htes", { headers: authHeaders(other) })).response.status, 403, who);
    }

    let row = await listed();
    assert.equal(row.status, "screening");
    assert.equal(row.hte_type, "private");
    assert.equal(row.screening_passed, false);
    assert.equal(row.last_screening, null);
    assert.equal(row.active_students, 0);
    assert.ok(Array.isArray(row.college_ids));
    assert.equal(row.takes_any_program, true, "no program list: it takes any program, so every college shows it");
    // The lists the page reads say whether they were cut.
    assert.equal((await jsonRequest("/api/coordinator/grade-sheet", { headers: authHeaders(director) })).body.truncated, false);
    assert.equal((await jsonRequest("/api/coordinator/clearance", { headers: authHeaders(director) })).body.truncated, false);

    const change = (status, version, token = director) =>
      jsonRequest(`/api/coordinator/company-records/${companyId}/hte-status`, jsonBody(token, "PUT", { status, expected_version: version }));

    // With a Director, the coordinators no longer decide.
    const byCoordinator = await change("approved", row.version, coordinatorToken);
    assert.equal(byCoordinator.response.status, 403);
    assert.equal(byCoordinator.body.code, "DIRECTOR_MANAGES");

    // Private: a passed screening first.
    const refused = await change("approved", row.version);
    assert.equal(refused.response.status, 409);
    assert.equal(refused.body.code, "SCREENING_REQUIRED");

    await pool.query(
      `INSERT INTO company_screenings (company_id, screened_by, screened_on, standing, work_environment, space_capacity, safety, decision, notes)
       VALUES ($1, 'COORD-0001', CURRENT_DATE, 4, 4, 4, 4, 'conditional', 'A desk for each intern')`,
      [companyId]
    );
    row = await listed();
    assert.equal(row.screening_passed, true);
    assert.equal(row.last_screening.decision, "conditional");
    assert.equal(row.last_screening.notes, "A desk for each intern");

    // From the version read: an old one is refused.
    assert.equal((await change("approved", row.version - 1)).response.status, 409);
    const approved = await change("approved", row.version);
    assert.equal(approved.response.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.old, "screening");
    row = await listed();
    assert.equal(row.status, "approved");

    const suspended = await change("suspended", row.version);
    assert.equal(suspended.response.status, 200, JSON.stringify(suspended.body));
    assert.equal((await listed()).status, "suspended");

    // A later re-screening that failed: the pass before it no longer counts.
    await pool.query(
      `INSERT INTO company_screenings (company_id, screened_by, screened_on, standing, work_environment, space_capacity, safety, decision, notes)
       VALUES ($1, 'COORD-0001', CURRENT_DATE + 1, 2, 2, 2, 2, 'fail', 'No supervisor on site')`,
      [companyId]
    );
    row = await listed();
    assert.equal(row.screening_passed, false);
    assert.equal(row.last_screening.decision, "fail");
    const again = await change("approved", row.version);
    assert.equal(again.response.status, 409);
    assert.equal(again.body.code, "SCREENING_REQUIRED");
  } finally {
    await pool.query(`DELETE FROM companies WHERE id = $1`, [companyId]);
    await pool.query(`DELETE FROM directors WHERE director_id = $1`, [directorId]);
    await pool.end();
  }
});

test("coordinator scopes: a scoped coordinator cannot list, open or decide a student outside their colleges or programs; with no scope they see everyone", async (t) => {
  if (needsWrites(t)) return;
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const coordinatorId = `SCOPE-C-${stamp}`.toUpperCase();
  const directorId = `SCOPE-D-${stamp}`.toUpperCase();
  const inside = `SCOPE-IN-${stamp}`.toUpperCase();
  const outside = `SCOPE-OUT-${stamp}`.toUpperCase();
  const bsit = (await pool.query(`SELECT id, college_id FROM programs WHERE short_code = 'BSIT'`)).rows[0];
  const bpa = (await pool.query(`SELECT id FROM programs WHERE short_code = 'BPA'`)).rows[0].id;
  const supervisor = await supervisorSession();
  const supervisorId = String(supervisor.supervisor.supervisor_id);
  await pool.query(
    `INSERT INTO coordinators (coordinator_id, email, password, name, must_change_password) VALUES ($1, $2, $3, 'Scoped Coordinator', FALSE)`,
    [coordinatorId, `${coordinatorId.toLowerCase()}@demo.invalid`, await bcrypt.hash("ScopedCoord123", 4)]
  );
  // Plan B Task 2: what a coordinator sees is a role grant, written by whoever makes the account (here: the test).
  await pool.query(
    `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by) VALUES ('faculty', $1, 'coordinator', 'campus', (SELECT id FROM campuses WHERE code = 'LN'), 'api.test')`,
    [coordinatorId]
  );
  await pool.query(
    `INSERT INTO directors (director_id, email, password, name, must_change_password) VALUES ($1, $2, $3, 'Scope Director', FALSE)`,
    [directorId, `${directorId.toLowerCase()}@demo.invalid`, await bcrypt.hash("ScopeDirector123", 4)]
  );
  for (const [sid, program] of [[inside, bsit.id], [outside, bpa]]) {
    await pool.query(
      `INSERT INTO students (student_id, email, password, name, is_active, supervisor_id, program_id, campus_id) VALUES ($1, $2, 'x', $3, TRUE, $4, $5, (SELECT id FROM campuses WHERE code = 'LN'))`,
      [sid, `${sid.toLowerCase()}@demo.invalid`, sid === inside ? "Scope Inside" : "Scope Outside", supervisorId, program]
    );
  }
  const logs = {};
  const made = { concern: null };
  for (const sid of [inside, outside]) {
    logs[sid] = (await pool.query(
      `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status) VALUES ($1, CURRENT_DATE - 30, NOW() - INTERVAL '30 days', NOW() - INTERVAL '30 days' + INTERVAL '8 hours', 8, 'Pending') RETURNING id`,
      [sid]
    )).rows[0].id;
  }
  try {
    const coordinator = (await jsonRequest("/api/login/coordinator", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: `${coordinatorId.toLowerCase()}@demo.invalid`, password: "ScopedCoord123" }) })).body.token;
    const director = (await jsonRequest("/api/login/director", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: `${directorId.toLowerCase()}@demo.invalid`, password: "ScopeDirector123" }) })).body.token;
    const listed = async () => {
      const body = (await jsonRequest(`/api/coordinator/students?q=SCOPE-`, { headers: authHeaders(coordinator) })).body;
      return (body.students ?? body).map((row) => row.student_id);
    };

    // No scope: every student, as before.
    assert.ok((await listed()).includes(outside), "with no scope, every student");

    // The Director gives the coordinator one college (BSIT's).
    const scoped = await jsonRequest(`/api/director/coordinators/${coordinatorId}/scopes`, jsonBody(director, "PUT", { college_ids: [bsit.college_id] }));
    assert.equal(scoped.response.status, 200, JSON.stringify(scoped.body));
    assert.equal((await jsonRequest(`/api/director/coordinators/${coordinatorId}/scopes`, jsonBody(director, "PUT", { college_ids: [999999999] }))).response.status, 400);
    const coordinators = (await jsonRequest("/api/director/coordinators", { headers: authHeaders(director) })).body.coordinators;
    assert.deepEqual(coordinators.find((row) => row.coordinator_id === coordinatorId).college_ids, [bsit.college_id]);

    // Lists: students, documents, the clearance board, the report behind the exports.
    const now = await listed();
    assert.ok(now.includes(inside), "a student of the college is listed");
    assert.ok(!now.includes(outside), "a student outside it is not");
    const board = (await jsonRequest("/api/coordinator/clearance", { headers: authHeaders(coordinator) })).body.students.map((row) => row.student_id);
    assert.ok(board.includes(inside) && !board.includes(outside), "the clearance board too");
    const report = await jsonRequest("/api/coordinator/report", { headers: authHeaders(coordinator) });
    assert.equal(report.response.status, 200, JSON.stringify(report.body).slice(0, 200));
    assert.ok(!JSON.stringify(report.body).includes(outside), "the report behind the exports too");
    const documents = await jsonRequest("/api/coordinator/documents", { headers: authHeaders(coordinator) });
    assert.ok(!documents.body.students.some((row) => row.student_id === outside), "the documents page too");

    // Opening a record: the same 404 as a student who does not exist.
    const overview = (sid) => jsonRequest(`/api/coordinator/students/${sid}/overview`, { headers: authHeaders(coordinator) });
    assert.equal((await overview(inside)).response.status, 200);
    const hidden = await overview(outside);
    const missing = await overview("NOBODY-AT-ALL-0000");
    assert.equal(hidden.response.status, 404);
    assert.deepEqual(hidden.body, missing.body, "outside the scope reads as not there");

    // Deciding: a log of a student outside is not found either; one inside is decided.
    const decide = (logId) => jsonRequest(`/api/attendance/${logId}/status`, jsonBody(coordinator, "PATCH", { status: "Verified" }));
    assert.equal((await decide(logs[outside])).response.status, 404, "a log outside the scope");
    assert.equal((await jsonRequest(`/api/coordinator/students/${outside}/clearance`, jsonBody(coordinator, "POST", { override_reason: "Testing a scoped coordinator." }))).response.status, 404);
    const bulk = await jsonRequest("/api/coordinator/clearance/bulk", jsonBody(coordinator, "POST", { student_ids: [outside] }));
    assert.equal(bulk.body.results[0].status, "missing", "bulk clearing skips a student outside");

    // Flagged logs (an unverified log 30 days old is flagged), and a supervisor's concern about an intern outside.
    const flagged = await jsonRequest("/api/coordinator/discrepancies", { headers: authHeaders(coordinator) });
    assert.equal(flagged.response.status, 200);
    assert.ok(!flagged.body.discrepancies.some((row) => row.student_id === outside), "flagged logs of students outside are not listed");
    assert.ok(flagged.body.discrepancies.some((row) => row.student_id === inside), "theirs are");
    const outsideOnly = await jsonRequest(`/api/coordinator/discrepancies?student_id=${outside}`, { headers: authHeaders(coordinator) });
    assert.equal(outsideOnly.body.discrepancies.length, 0, "not even when asked for by id");
    const concern = (await pool.query(
      `INSERT INTO complaints (report_type, category, description, filed_by_supervisor_id, reported_student_id)
       VALUES ('student', 'Attendance', 'Scope check concern.', $1, $2) RETURNING id`,
      [supervisorId, outside]
    )).rows[0].id;
    made.concern = concern;
    assert.equal((await jsonRequest(`/api/complaints/${concern}/messages`, { headers: authHeaders(coordinator) })).response.status, 404, "a supervisor's concern about a student outside");
    assert.equal((await jsonRequest(`/api/coordinator/complaints/${concern}/resolve`, jsonBody(coordinator, "PATCH", { status: "In Review" }))).response.status, 404);
    assert.equal((await jsonRequest(`/api/complaints/${concern}/messages`, { headers: authHeaders(coordinatorToken) })).response.status, 200, "an unscoped coordinator opens it");

    // The unscoped coordinator still sees everyone.
    const everyone = (await jsonRequest(`/api/coordinator/students?q=SCOPE-`, { headers: authHeaders(coordinatorToken) })).body;
    assert.ok((everyone.students ?? everyone).some((row) => row.student_id === outside));

    // The scope change is audited with the old and the new value.
    let audit;
    for (let i = 0; i < 20 && !audit; i += 1) {
      audit = (await pool.query(`SELECT details FROM audit_log WHERE action = 'coordinator.scope' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [coordinatorId])).rows[0];
      if (!audit) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.deepEqual(audit.details.college_ids, [bsit.college_id]);
    assert.deepEqual(audit.details.old_college_ids, []);
  } finally {
    if (made.concern) await pool.query(`DELETE FROM complaints WHERE id = $1`, [made.concern]);
    await pool.query(`DELETE FROM attendance WHERE student_id = ANY($1::varchar[])`, [[inside, outside]]);
    await pool.query(`DELETE FROM notifications WHERE student_id = ANY($1::varchar[])`, [[inside, outside]]);
    await pool.query(`DELETE FROM students WHERE student_id = ANY($1::varchar[])`, [[inside, outside]]);
    await pool.query(`DELETE FROM coordinators WHERE coordinator_id = $1`, [coordinatorId]);
    await pool.query(`DELETE FROM directors WHERE director_id = $1`, [directorId]);
    await pool.end();
  }
});

test("until an OJT Director exists the coordinators keep the office's powers; once one does, programs, the rules and coordinator accounts are the Director's", async (t) => {
  if (needsWrites(t)) return;
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const directorId = `OFFICE-D-${stamp}`.toUpperCase();
  const program = (await pool.query(`SELECT id, required_hours FROM programs WHERE short_code = 'BSCS'`)).rows[0];
  const office = async () => (await jsonRequest("/api/coordinator/office", { headers: authHeaders(coordinatorToken) })).body.director_exists;
  try {
    // No Director: the coordinator edits a program, as before.
    assert.equal(await office(), false, "no Director yet: the coordinator's Home shows the banner");
    assert.equal((await jsonRequest(`/api/coordinator/programs/${program.id}`, jsonBody(coordinatorToken, "PUT", { required_hours: 300 }))).response.status, 200);

    await pool.query(
      `INSERT INTO directors (director_id, email, password, name, must_change_password) VALUES ($1, $2, $3, 'Office Director', FALSE)`,
      [directorId, `${directorId.toLowerCase()}@demo.invalid`, await bcrypt.hash("OfficeDirector123", 4)]
    );
    const director = (await jsonRequest("/api/login/director", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: `${directorId.toLowerCase()}@demo.invalid`, password: "OfficeDirector123" }) })).body.token;
    assert.equal(await office(), true);

    // Now the coordinator is refused, with the reason; the Director is not.
    const asCoordinator = await jsonRequest(`/api/coordinator/programs/${program.id}`, jsonBody(coordinatorToken, "PUT", { required_hours: 320 }));
    assert.equal(asCoordinator.response.status, 403);
    assert.equal(asCoordinator.body.code, "DIRECTOR_MANAGES");
    assert.equal((await jsonRequest(`/api/coordinator/programs/${program.id}`, jsonBody(director, "PUT", { required_hours: 320 }))).response.status, 200);
    assert.equal((await jsonRequest("/api/coordinator/ojt-settings/deployment_gate_enabled", jsonBody(coordinatorToken, "PUT", { value: false }))).response.status, 403);
    assert.equal((await jsonRequest("/api/coordinator/ojt-settings/deployment_gate_enabled", jsonBody(director, "PUT", { value: false }))).response.status, 200);
    assert.equal((await jsonRequest("/api/coordinator/coordinators", jsonBody(coordinatorToken, "POST", { coordinator_id: `X-${stamp}`, name: "Nobody", email: `x.${stamp}@demo.invalid`, password: "TempPass12345" }))).response.status, 403);
    assert.equal((await jsonRequest("/api/coordinator/coordinators/COORD-0001/status", jsonBody(coordinatorToken, "PATCH", { is_active: true }))).response.status, 403);
    assert.equal((await jsonRequest("/api/coordinator/coordinators/DEMO-COORD-0001/reset-password", jsonBody(coordinatorToken, "POST", { password: "TempPass12345" }))).response.status, 403);
    // Blocks and students stay with the coordinators.
    assert.equal((await jsonRequest("/api/coordinator/academics", { headers: authHeaders(coordinatorToken) })).response.status, 200);
    assert.equal((await jsonRequest("/api/coordinator/academics", { headers: authHeaders(director) })).response.status, 200);

    // A deactivated Director gives the powers back.
    await pool.query(`UPDATE directors SET is_active = FALSE WHERE director_id = $1`, [directorId]);
    assert.equal(await office(), false);
    assert.equal((await jsonRequest(`/api/coordinator/programs/${program.id}`, jsonBody(coordinatorToken, "PUT", { required_hours: program.required_hours }))).response.status, 200);
  } finally {
    await pool.query(`UPDATE programs SET required_hours = $2 WHERE id = $1`, [program.id, program.required_hours]);
    await pool.query(`DELETE FROM directors WHERE director_id = $1`, [directorId]);
    await pool.end();
  }
});

test("director:create makes a Director account that must change its password, with a temporary password shown once", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const email = `made.${Date.now().toString(36)}@demo.invalid`;
  try {
    const printed = runBackendScript("create-director.ts", "--email", email, "--name", "Made By Script");
    const password = /Temporary password[^:]*: (\S+)/.exec(printed)?.[1];
    assert.ok(password, "the temporary password is printed");
    const row = (await pool.query(`SELECT must_change_password, is_active, password FROM directors WHERE email = $1`, [email])).rows[0];
    assert.equal(row.must_change_password, true);
    assert.equal(row.is_active, true);
    assert.match(row.password, /^\$2[aby]\$12\$/, "stored hashed");
    const signIn = await jsonRequest("/api/login/director", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
    assert.equal(signIn.response.status, 200);
    assert.throws(() => runBackendScript("create-director.ts", "--email", email, "--name", "Twice"), "the same email cannot be used twice");
    runBackendScript("create-director.ts", "--email", email, "--deactivate");
    assert.equal((await pool.query(`SELECT is_active FROM directors WHERE email = $1`, [email])).rows[0].is_active, false, "--deactivate");
    const refused = await jsonRequest("/api/login/director", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
    assert.equal(refused.response.status, 403, "a deactivated Director cannot sign in");
  } finally {
    await pool.query(`DELETE FROM directors WHERE email = $1`, [email]);
    await pool.end();
  }
});

/*
| Phase 1.7: the IT administrator's portal, and the duties kept apart
*/

/** An administrator account for one test, signed in. Removed by its cleanup. */
async function adminSession(pool, stamp) {
  const bcrypt = require("bcryptjs");
  const id = `ADM-T-${stamp}`.toUpperCase();
  const email = `admin.${stamp}@demo.invalid`;
  const password = "AdminPass12345";
  await pool.query(
    `INSERT INTO system_admins (admin_id, email, password, name, must_change_password) VALUES ($1, $2, $3, 'Test Administrator', FALSE)`,
    [id, email, await bcrypt.hash(password, 4)]
  );
  const signIn = await jsonRequest("/api/login/admin", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(signIn.response.status, 200, JSON.stringify(signIn.body));
  return { id, email, password, token: signIn.body.token, body: signIn.body };
}

/** A coordinator made for one test, signed in. */
async function throwawayCoordinator(pool, stamp) {
  const bcrypt = require("bcryptjs");
  const id = `CO-T-${stamp}`.toUpperCase();
  const email = `co.${stamp}@demo.invalid`;
  const password = "CoordPass12345";
  await pool.query(
    `INSERT INTO coordinators (coordinator_id, email, password, name, must_change_password) VALUES ($1, $2, $3, 'Made Up Coordinator', FALSE)`,
    [id, email, await bcrypt.hash(password, 4)]
  );
  // A coordinator is someone with a live coordinator grant, as a real one has (Plan B Task 6, fix round 1).
  await pool.query(
    `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
     VALUES ('faculty', $1, 'coordinator', 'campus', (SELECT id FROM campuses WHERE code = 'LN'), 'test', 'throwaway coordinator')`,
    [id]
  );
  const signIn = await login("coordinator", email, password);
  return { id, email, password, token: signIn.token };
}

const attemptKey = (role, identifier) =>
  require("node:crypto").createHash("sha256").update(`${role}:${String(identifier).trim().toLowerCase()}`).digest("hex");

test("admin:create makes an administrator account that must change its password, with a temporary password shown once", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const email = `made.admin.${Date.now().toString(36)}@demo.invalid`;
  try {
    const printed = runBackendScript("create-admin.ts", "--email", email, "--name", "Made By Script");
    const password = /Temporary password[^:]*: (\S+)/.exec(printed)?.[1];
    assert.ok(password, "the temporary password is printed");
    const row = (await pool.query(`SELECT must_change_password, is_active, password, admin_id FROM system_admins WHERE email = $1`, [email])).rows[0];
    assert.equal(row.must_change_password, true);
    assert.equal(row.is_active, true);
    assert.match(row.admin_id, /^\d{2}-LN-0\d\d$/, "an administrator's ID: the year, Lingayen by default, 001 to 099");
    assert.match(password, /^(?=.*[A-Z])(?=.*[a-z])(?=.*\d)[A-Za-z\d]{14}$/, "14 characters, every kind the policy asks for");
    assert.match(row.password, /^\$2[aby]\$12\$/, "stored hashed");
    const signIn = await jsonRequest("/api/login/admin", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
    assert.equal(signIn.response.status, 200);
    assert.throws(() => runBackendScript("create-admin.ts", "--email", email, "--name", "Twice"), "the same email cannot be used twice");
    runBackendScript("create-admin.ts", "--email", email, "--deactivate");
    assert.equal((await pool.query(`SELECT is_active FROM system_admins WHERE email = $1`, [email])).rows[0].is_active, false);
    const refused = await jsonRequest("/api/login/admin", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
    assert.equal(refused.response.status, 403, "a deactivated administrator cannot sign in");
  } finally {
    await pool.query(`DELETE FROM system_admins WHERE email = $1`, [email]);
    await pool.end();
  }
});

test("the administrator signs in, has their own pages, and is refused every route about students, documents, attendance, photos, evaluations, grades, journals, reports and messages", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const admin = await adminSession(pool, stamp);
  try {
    assert.equal(admin.body.admin.admin_id, admin.id);
    assert.equal(Object.hasOwn(admin.body.admin, "password"), false, "the stored password is never sent");
    const wrong = await jsonRequest("/api/login/admin", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: admin.email, password: "WrongPass12345" }) });
    assert.equal(wrong.response.status, 401);
    // A coordinator's password does not open the administrator's door.
    assert.equal((await jsonRequest("/api/login/admin", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: coordinatorEmail, password: coordinatorPassword }) })).response.status, 401);

    const as = (path) => jsonRequest(path, { headers: authHeaders(admin.token) });
    assert.equal((await as(`/api/admins/${admin.id}/profile`)).response.status, 200);
    assert.equal((await as(`/api/notifications/admin/${admin.id}`)).response.status, 200);
    const saved = await jsonRequest(`/api/admins/${admin.id}/profile`, jsonBody(admin.token, "PUT", { name: "Test Administrator Two", email: admin.email }));
    assert.equal(saved.response.status, 200);
    assert.equal(saved.body.admin.name, "Test Administrator Two");

    // The separation of duties: every route someone else may use refuses the administrator.
    const notForAdmin = sweepRoutes.filter((route) => route.roles && !route.roles.includes("admin"));
    assert.ok(notForAdmin.length > 200, `only ${notForAdmin.length} routes were checked`);
    const groups = /students|documents|attendance|attachments|photos|evaluations|grades|journals|reports|messages|complaints|tasks|uploads/;
    assert.ok(notForAdmin.filter((route) => groups.test(route.path)).length > 50, "the record routes are among them");
    for (const route of notForAdmin) {
      assert.equal(await sweepStatus(route, admin.token), 403, `${route.key} (${route.where}) should refuse the administrator`);
    }
    // And the administrator's routes say nothing personal: accounts are who, never what is in them.
    const found = await as(`/api/admin/accounts?q=${encodeURIComponent(student.student_id)}`);
    assert.equal(found.response.status, 200);
    const row = found.body.accounts.find((account) => account.role === "student" && account.id === String(student.student_id).trim());
    assert.ok(row, "a student can be found by ID");
    assert.deepEqual(Object.keys(row).sort(), ["email", "id", "is_active", "locked", "must_change_password", "name", "role"]);
    assert.equal((await as("/api/admin/accounts?role=nobody")).response.status, 400);

    // Password change, as every account.
    const change = (body, tok = admin.token) => jsonRequest(`/api/admins/${admin.id}/password`, jsonBody(tok, "PUT", body));
    assert.equal((await change({ current_password: "WrongPass12345", new_password: "NewAdminPass456" })).response.status, 401);
    const changed = await change({ current_password: admin.password, new_password: "NewAdminPass456" });
    assert.equal(changed.response.status, 200, JSON.stringify(changed.body));
    assert.equal((await as(`/api/admins/${admin.id}/profile`)).response.status, 403, "the old session has ended");
  } finally {
    await pool.query(`DELETE FROM system_admins WHERE admin_id = $1`, [admin.id]);
    await pool.end();
  }
});

test("the administrator unlocks a login, ends sessions, deactivates and reactivates, and makes Director and administrator accounts; each is in the audit log", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const admin = await adminSession(pool, stamp);
  const coordinator = await throwawayCoordinator(pool, stamp);
  const act = (role, id, action) => jsonRequest(`/api/admin/accounts/${role}/${encodeURIComponent(id)}`, jsonBody(admin.token, "POST", { action }));
  try {
    // A locked login is shown as locked and lifted.
    await pool.query(
      `INSERT INTO login_attempts (key_hash, window_start, failures, locked_until) VALUES ($1, NOW(), 9, NOW() + INTERVAL '15 minutes')
       ON CONFLICT (key_hash) DO UPDATE SET locked_until = EXCLUDED.locked_until`,
      [attemptKey("coordinator", coordinator.email)]
    );
    const search = async () =>
      (await jsonRequest(`/api/admin/accounts?q=${encodeURIComponent(coordinator.email)}&role=coordinator`, { headers: authHeaders(admin.token) })).body.accounts[0];
    assert.equal((await search()).locked, true);
    const unlocked = await act("coordinator", coordinator.id, "unlock");
    assert.equal(unlocked.response.status, 200, JSON.stringify(unlocked.body));
    assert.match(unlocked.body.message, /can sign in again/);
    assert.equal((await search()).locked, false);

    // Ending the sessions: the old token is refused.
    assert.equal((await jsonRequest("/api/coordinator/students", { headers: authHeaders(coordinator.token) })).response.status, 200);
    const ended = await act("coordinator", coordinator.id, "end_sessions");
    assert.equal(ended.response.status, 200);
    assert.match(ended.body.message, /They will have to sign in again/);
    assert.equal((await jsonRequest("/api/coordinator/students", { headers: authHeaders(coordinator.token) })).response.status, 401);

    // Deactivate, then reactivate.
    assert.equal((await act("coordinator", coordinator.id, "deactivate")).response.status, 200);
    assert.equal((await search()).is_active, false);
    assert.equal((await jsonRequest("/api/login/coordinator", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: coordinator.email, password: coordinator.password }) })).response.status, 403);
    assert.equal((await act("coordinator", coordinator.id, "reactivate")).response.status, 200);
    assert.equal((await search()).is_active, true);

    // Refusals: an unknown action or kind, the administrator's own account, the last administrator.
    assert.equal((await act("coordinator", coordinator.id, "delete")).response.status, 400);
    assert.equal((await act("nobody", coordinator.id, "unlock")).response.status, 404);
    assert.equal((await act("coordinator", "NO-SUCH-ONE", "unlock")).response.status, 404);
    assert.equal((await act("admin", admin.id, "deactivate")).response.status, 409);
    // Email is not set up on the test server: a temporary password cannot reach anyone, so none is set.
    const before = (await pool.query(`SELECT password FROM coordinators WHERE coordinator_id = $1`, [coordinator.id])).rows[0].password;
    const temporary = await act("coordinator", coordinator.id, "temporary_password");
    assert.equal(temporary.response.status, 503);
    assert.equal(temporary.body.code, "EMAIL_OFF");
    assert.equal((await pool.query(`SELECT password FROM coordinators WHERE coordinator_id = $1`, [coordinator.id])).rows[0].password, before);
    const made = await jsonRequest("/api/admin/accounts", jsonBody(admin.token, "POST", { kind: "director", email: `new.dir.${stamp}@demo.invalid`, name: "New Director" }));
    assert.equal(made.response.status, 503, "a new account needs email for its temporary password");
    assert.equal((await jsonRequest("/api/admin/accounts", jsonBody(admin.token, "POST", { kind: "student", email: "x@demo.invalid", name: "Student" }))).response.status, 400, "students are made by coordinators");
    for (const campus of [undefined, "XX"]) {
      const noCampus = await jsonRequest("/api/admin/accounts", jsonBody(admin.token, "POST", { kind: "admin", email: `new.adm.${stamp}@demo.invalid`, name: "New Admin", campus }));
      assert.equal(noCampus.response.status, 400, `an administrator needs a known campus (${campus})`);
    }

    // Each change is in the audit log, as the administrator's, and the Director's Audit can read it.
    const logged = (
      await pool.query(`SELECT action FROM audit_log WHERE actor_role = 'admin' AND actor_id = $1 ORDER BY id`, [admin.id])
    ).rows.map((entry) => entry.action);
    for (const action of ["account.unlock", "account.end_sessions", "account.deactivate", "account.activate"]) {
      assert.ok(logged.includes(action), `${action} is logged (${logged.join(", ")})`);
    }
    const audit = await jsonRequest(`/api/coordinator/audit?actor_role=admin&person=${encodeURIComponent(admin.id)}`, { headers: authHeaders(admin.token) });
    assert.equal(audit.response.status, 200);
    assert.ok(audit.body.entries.some((entry) => entry.action === "account.unlock" && entry.actor_name === "Test Administrator"));
    const exported = await fetch(new URL(`/api/coordinator/audit/export?actor_role=admin`, apiBaseUrl), { headers: authHeaders(admin.token) });
    assert.equal(exported.status, 200);
    assert.match(await exported.text(), /account\.unlock/);
  } finally {
    await pool.query(`DELETE FROM login_attempts WHERE key_hash = $1`, [attemptKey("coordinator", coordinator.email)]);
    await pool.query(`DELETE FROM coordinators WHERE coordinator_id = $1`, [coordinator.id]);
    await pool.query(`DELETE FROM system_admins WHERE admin_id = $1`, [admin.id]);
    await pool.end();
  }
});

test("a temporary password goes to its owner by email only, and the old password stops working; when the email fails nothing changes", async (t) => {
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { actOnAccount, createAccount } = require("../src/services/adminAccounts.ts");
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const coordinator = await throwawayCoordinator(pool, stamp);
  const sent = [];
  const closed = [];
  const deps = (send) => ({
    pool,
    loginAttemptKey: attemptKey,
    send,
    emailConfigured: () => true,
    closeStreams: (account) => closed.push(account),
    siteAddress: () => "https://internet.example.invalid",
  });
  const newDirectorEmail = `dir.mail.${stamp}@demo.invalid`;
  try {
    // A failed email keeps the old password.
    await assert.rejects(
      actOnAccount(deps(async () => { throw new Error("the mail service is down"); }), { id: "ADM-0000" }, "coordinator", coordinator.id, "temporary_password"),
      /mail service is down/
    );
    assert.ok((await login("coordinator", coordinator.email, coordinator.password)).token, "the old password still works");
    await pool.query(
      `INSERT INTO login_attempts (key_hash, window_start, failures, locked_until) VALUES ($1, NOW(), 9, NOW() + INTERVAL '15 minutes')`,
      [attemptKey("coordinator", coordinator.id)]
    );

    const done = await actOnAccount(deps(async (email) => { sent.push(email); }), { id: "ADM-0000" }, "coordinator", coordinator.id, "temporary_password");
    assert.match(done.message, /emailed to Made Up Coordinator/);
    assert.equal(Object.hasOwn(done, "password"), false, "the administrator is never told the password");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, coordinator.email, "it goes to the owner");
    assert.equal(sent[0].kind, "account");
    const password = /^ {4}(\S+)$/m.exec(sent[0].text)?.[1];
    assert.ok(password, "the email holds the password");
    assert.match(sent[0].text, /https:\/\/internet\.example\.invalid/);
    const row = (await pool.query(`SELECT must_change_password FROM coordinators WHERE coordinator_id = $1`, [coordinator.id])).rows[0];
    assert.equal(row.must_change_password, true);
    assert.equal((await pool.query(`SELECT 1 FROM login_attempts WHERE key_hash = $1`, [attemptKey("coordinator", coordinator.id)])).rows.length, 0, "the lockout is lifted");
    assert.deepEqual(closed.at(-1), { role: "coordinator", id: coordinator.id });
    const oldPassword = await jsonRequest("/api/login/coordinator", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: coordinator.email, password: coordinator.password }) });
    assert.equal(oldPassword.response.status, 401, "the old password no longer works");
    const newPassword = await jsonRequest("/api/login/coordinator", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: coordinator.email, password }) });
    assert.equal(newPassword.response.status, 200);
    assert.equal((await jsonRequest("/api/coordinator/students", { headers: authHeaders(coordinator.token) })).response.status, 401, "the old session has ended");

    // A new Director: made, and its password emailed to it.
    const made = await createAccount(deps(async (email) => { sent.push(email); }), "director", newDirectorEmail, "Mailed Director");
    assert.match(made.account.id, /^DIR-\d{4}$/);
    assert.equal(sent.at(-1).to, newDirectorEmail);
    const directorPassword = /^ {4}(\S+)$/m.exec(sent.at(-1).text)?.[1];
    const director = await jsonRequest("/api/login/director", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: newDirectorEmail, password: directorPassword }) });
    assert.equal(director.response.status, 200);
    assert.equal((await pool.query(`SELECT must_change_password FROM directors WHERE email = $1`, [newDirectorEmail])).rows[0].must_change_password, true);
    await assert.rejects(createAccount(deps(async () => undefined), "director", newDirectorEmail, "Twice"), /already has that email/);
  } finally {
    await pool.query(`DELETE FROM directors WHERE email = $1`, [newDirectorEmail]);
    await pool.query(`DELETE FROM login_attempts WHERE key_hash = $1`, [attemptKey("coordinator", coordinator.id)]);
    await pool.query(`DELETE FROM coordinators WHERE coordinator_id = $1`, [coordinator.id]);
    await pool.end();
  }
});

test("the administrator's system pages: status, health, backups, warnings and the maintenance notice; coordinators then hear only whether something is wrong", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const before = (await jsonRequest("/api/coordinator/system-status", { headers: authHeaders(coordinatorToken) })).body;
  assert.equal(typeof before.email.on, "boolean", "without an administrator the coordinator sees the full card");
  const admin = await adminSession(pool, stamp);
  const as = (path) => jsonRequest(path, { headers: authHeaders(admin.token) });
  try {
    const status = await as("/api/admin/system-status");
    assert.equal(status.response.status, 200);
    assert.equal(typeof status.body.email.on, "boolean");
    assert.ok(status.body.backups.database);
    assert.equal(JSON.stringify(status.body).includes(process.env.JWT_SECRET), false, "no setting's value is sent");

    const health = await as("/api/admin/health");
    assert.equal(health.response.status, 200);
    assert.equal(health.body.database.ok, true);
    assert.match(health.body.migrations.latest, /^\d{3}_.+\.sql$/);
    assert.deepEqual(health.body.migrations.waiting, []);
    for (const row of health.body.uploads.by_kind) assert.deepEqual(Object.keys(row).sort(), ["bytes", "files", "kind", "role"], "totals, never whose");

    assert.equal((await as("/api/admin/problems")).response.status, 200);
    const backups = await as("/api/admin/backups");
    assert.equal(backups.response.status, 200);
    assert.ok(Array.isArray(backups.body.runs) && Array.isArray(backups.body.photo_purges));
    const pack = await jsonRequest("/api/admin/backups/uploads", { method: "POST", headers: authHeaders(admin.token) });
    assert.equal(pack.response.status, 409, "backups are not set up on the test server");
    const drill = await jsonRequest("/api/admin/backups/restore-drill", jsonBody(admin.token, "POST", { detail: "Restored a made-up backup for the test." }));
    assert.equal(drill.response.status, 201);
    assert.equal((await jsonRequest("/api/admin/storage-test", { method: "POST", headers: authHeaders(admin.token) })).response.status, 200);
    assert.equal((await jsonRequest("/api/admin/email-test", { method: "POST", headers: authHeaders(admin.token) })).response.status, 503);

    const warnings = (await as("/api/admin/warnings")).body.warnings;
    assert.deepEqual(warnings.map((warning) => warning.key), ["cors", "consent", "photo_retention", "privacy_notice", "push", "backups"]);
    for (const warning of warnings) assert.equal(typeof warning.ok, "boolean");

    // The maintenance notice: set, read by anyone, taken down.
    const notice = (message) => jsonRequest("/api/admin/notice", jsonBody(admin.token, "PUT", { message }));
    assert.equal((await notice("ab")).response.status, 400);
    assert.equal((await notice("x".repeat(301))).response.status, 400);
    assert.equal((await jsonRequest("/api/admin/notice", jsonBody(coordinatorToken, "PUT", { message: "Not yours." }))).response.status, 403);
    const up = await notice("  INTERNet is down for upkeep on Saturday, 8 to 10 pm.  ");
    assert.equal(up.response.status, 200);
    const read = await jsonRequest("/api/system-notice");
    assert.equal(read.response.status, 200);
    assert.equal(read.body.notice.message, "INTERNet is down for upkeep on Saturday, 8 to 10 pm.");
    const down = await notice(null);
    assert.equal(down.body.old, "INTERNet is down for upkeep on Saturday, 8 to 10 pm.");
    assert.equal((await jsonRequest("/api/system-notice")).body.notice, null);
    const logged = (await pool.query(`SELECT action, details FROM audit_log WHERE actor_role = 'admin' AND actor_id = $1 AND action = 'system.notice' ORDER BY id`, [admin.id])).rows;
    assert.equal(logged.length, 2);

    // With an administrator, the coordinator's card is one line and the rest is the administrator's.
    const after = await jsonRequest("/api/coordinator/system-status", { headers: authHeaders(coordinatorToken) });
    assert.equal(after.response.status, 200);
    assert.equal(after.body.managed_by_admin, true);
    assert.equal(typeof after.body.something_wrong, "boolean");
    assert.equal(Object.hasOwn(after.body, "email"), false);
    const problems = await jsonRequest("/api/coordinator/problems", { headers: authHeaders(coordinatorToken) });
    assert.equal(problems.response.status, 403);
    assert.equal(problems.body.code, "ADMIN_MANAGES");
  } finally {
    await pool.query(`UPDATE system_notice SET message = NULL WHERE id = 1`);
    await pool.query(`DELETE FROM backup_runs WHERE recorded_by = $1`, [admin.id]);
    await pool.query(`DELETE FROM system_admins WHERE admin_id = $1`, [admin.id]);
    await pool.end();
  }
});

/*
| Phase 1.5: the instructor's evaluation and the 50/50 final grade
*/

test("the final grade: weights, the split, rounding half up, and a grade waiting for a half", () => {
  require("tsx/cjs");
  const grade = require("../src/services/finalGrade.ts");
  assert.deepEqual(grade.DEFAULT_WEIGHTS, { logs: 25, punctuality: 25, preparation: 25, conduct: 25 });
  assert.equal(grade.instructorGrade({ logs: 80, punctuality: 90, preparation: 70, conduct: 100 }, grade.DEFAULT_WEIGHTS), 85);
  assert.equal(grade.instructorGrade({ logs: 80, punctuality: 90, preparation: 70, conduct: 100 }, { logs: 40, punctuality: 20, preparation: 20, conduct: 20 }), 84);
  assert.deepEqual(grade.finalGrade(90, 80, 50), { final: 85, state: "final" });
  assert.deepEqual(grade.finalGrade(90, 80, 60), { final: 86, state: "final" });
  assert.deepEqual(grade.finalGrade(91.15, 88.1, 50), { final: 89.63, state: "final" }, "89.625 rounds half up");
  assert.equal(grade.round2(1.005), 1.01);
  assert.deepEqual(grade.finalGrade(null, 80, 50), { final: null, state: "waiting_hte" });
  assert.deepEqual(grade.finalGrade(90, null, 50), { final: null, state: "waiting_instructor" });
  assert.deepEqual(grade.finalGrade(null, null, 50), { final: null, state: "waiting_both" });
  // The HTE half: the form's own grade, or an unweighted form's average on the same scale.
  assert.equal(grade.hteGrade({ grade: "91.00", average: 4.1, scale_max: 5 }), 91);
  assert.equal(grade.hteGrade({ grade: null, average: 4, scale_max: 5 }), 90);
  assert.equal(grade.hteGrade(null), null);
  // Weights: whole numbers adding up to 100.
  assert.deepEqual(grade.readWeights({ logs: 40, punctuality: 20, preparation: 20, conduct: 20 }), { logs: 40, punctuality: 20, preparation: 20, conduct: 20 });
  assert.match(grade.readWeights({ logs: 40, punctuality: 20, preparation: 20, conduct: 10 }).problem, /add up to 90/);
  assert.match(grade.readWeights({ logs: 25.5, punctuality: 25, preparation: 25, conduct: 24.5 }).problem, /whole number/);
  assert.deepEqual(grade.weightsOf(null), grade.DEFAULT_WEIGHTS);
  // Scores: 0 to 100, at most 2 decimals.
  assert.equal(grade.readScore(87.25), 87.25);
  assert.equal(grade.readScore(100.5), null);
  assert.equal(grade.readScore(87.255), null);
  assert.equal(grade.readScore("90"), null);
  // The 1.00 to 5.00 scale, from the percentage rounded to 2 decimals.
  for (const [percent, equivalent] of [[100, "1.00"], [97, "1.00"], [96.99, "1.25"], [94, "1.25"], [90.5, "1.75"], [87.5, "2.00"], [85, "2.00"], [75, "3.00"], [74.99, "5.00"], [60, "5.00"]]) {
    assert.equal(grade.equivalentGrade(percent), equivalent, String(percent));
  }
});

test("the instructor's evaluation, the grade sheet, and a grade the student sees only once released", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const id = `GRADE-${stamp}`.toUpperCase();
  const email = `grade.${stamp}@demo.invalid`;
  const bcrypt = require("bcryptjs");
  await pool.query(
    `INSERT INTO students (student_id, email, password, name, is_active, must_change_password, campus_id) VALUES ($1, $2, $3, 'Made Up Grade Trainee', TRUE, FALSE, (SELECT id FROM campuses WHERE code = 'LN'))`,
    [id, email, await bcrypt.hash("GradePass12345", 4)]
  );
  const coordinator = jsonBody.bind(null, coordinatorToken);
  const save = (body) => jsonRequest(`/api/coordinator/students/${id}/instructor-evaluation`, coordinator("PUT", body));
  const sheet = async () =>
    (await jsonRequest(`/api/coordinator/grade-sheet`, { headers: authHeaders(coordinatorToken) })).body.students.find((row) => row.student_id === id);
  try {
    const trainee = await login("student", email, "GradePass12345");
    const own = () => jsonRequest(`/api/students/${id}/final-grade`, { headers: authHeaders(trainee.token) });

    // Nothing yet: waiting for both halves.
    assert.equal((await sheet()).state, "waiting_both");
    const breakdown = await jsonRequest(`/api/coordinator/students/${id}/final-grade`, { headers: authHeaders(coordinatorToken) });
    assert.equal(breakdown.response.status, 200);
    assert.equal(breakdown.body.split, 50);
    assert.equal(breakdown.body.suggestions.punctuality.score, null, "nothing was due yet");
    assert.equal(breakdown.body.suggestions.logs.score, null);

    // The instructor's half, checked first.
    assert.equal((await save({ logs: 101, punctuality: 90, preparation: 70, conduct: 100 })).response.status, 400);
    assert.equal((await save({ logs: 80, punctuality: 90, preparation: 70 })).response.status, 400);
    const first = await save({ logs: 80, punctuality: 90, preparation: 70, conduct: 100, remarks: "Steady and prepared." });
    assert.equal(first.response.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.version, 1);
    assert.equal(first.body.grade.instructor, 85);
    assert.equal(first.body.grade.state, "waiting_hte");
    // A save made from an old version is refused.
    assert.equal((await save({ logs: 80, punctuality: 90, preparation: 70, conduct: 100 })).response.status, 409);
    assert.equal((await save({ logs: 80, punctuality: 90, preparation: 70, conduct: 100, version: 7 })).body.code, "STALE");

    // The HTE half: the supervisor's final evaluation, grade 90.
    const form = (await pool.query(`SELECT id FROM evaluation_forms ORDER BY id LIMIT 1`)).rows[0].id;
    await pool.query(
      `INSERT INTO final_evaluations (student_id, form_id, form_snapshot, supervisor_id, supervisor_name, ratings, average, remarks, grade)
       VALUES ($1, $2, '{"scale_max": 5, "criteria": []}'::jsonb, 'SUP-T', 'Made Up Supervisor', '{}'::jsonb, 4, 'Good work all through.', 90)`,
      [id, form]
    );
    let row = await sheet();
    assert.deepEqual([row.hte, row.instructor, row.final, row.equivalent, row.state], [90, 85, 87.5, "2.00", "final"]);
    assert.equal(row.released_at, null);
    assert.deepEqual((await own()).body, { released: false }, "not released: the student sees nothing");

    // Released: the student sees it, and hears.
    assert.equal((await jsonRequest("/api/coordinator/grades/release", coordinator("POST", { student_ids: [] }))).response.status, 400);
    const released = await jsonRequest("/api/coordinator/grades/release", coordinator("POST", { student_ids: [id, "NO-SUCH-STUDENT"] }));
    assert.equal(released.response.status, 200, JSON.stringify(released.body));
    assert.equal(released.body.message, "Grades released for 1 student.");
    assert.deepEqual(released.body.left, { waiting: 0, already_released: 0, not_found: 1, changed_meanwhile: 0 });
    const seen = await own();
    assert.equal(seen.body.released, true);
    assert.equal(seen.body.grade, 87.5);
    assert.equal(seen.body.equivalent, "2.00", "and on the 1.00 to 5.00 scale");
    const told = await pool.query(`SELECT 1 FROM notifications WHERE student_id = $1 AND title = 'Final grade released' AND message LIKE '%2.00 (87.50)%'`, [id]);
    assert.equal(told.rows.length, 1);
    // Releasing again changes nothing.
    assert.equal((await jsonRequest("/api/coordinator/grades/release", coordinator("POST", { student_ids: [id] }))).body.left.already_released, 1);

    // A change after the release: the sheet says so, the student keeps what was released until it is released again.
    const changed = await save({ logs: 100, punctuality: 90, preparation: 70, conduct: 100, version: 1 });
    assert.equal(changed.response.status, 200);
    assert.deepEqual(changed.body.old, { logs: 80, punctuality: 90, preparation: 70, conduct: 100 });
    row = await sheet();
    assert.equal(row.final, 90);
    assert.equal(row.changed_since_release, true);
    assert.equal((await own()).body.grade, 87.5);
    await jsonRequest("/api/coordinator/grades/release", coordinator("POST", { student_ids: [id] }));
    assert.equal((await own()).body.grade, 90);

    // The split is an OJT rule; with 60 for the HTE the final moves.
    const split = await jsonRequest("/api/coordinator/ojt-settings/grade_split_hte", coordinator("PUT", { value: 60 }));
    assert.equal(split.response.status, 200, JSON.stringify(split.body));
    assert.equal((await jsonRequest("/api/coordinator/ojt-settings/grade_split_hte", coordinator("PUT", { value: 100 }))).response.status, 400);
    assert.equal((await sheet()).final, 90, "90 and 90 stay 90");

    // The term's weights (the office's); a term that does not exist, or weights that do not add up, are refused.
    const term = (await pool.query(`SELECT id FROM terms ORDER BY id LIMIT 1`)).rows[0];
    if (term) {
      const before = (await pool.query(`SELECT grade_weights FROM terms WHERE id = $1`, [term.id])).rows[0].grade_weights;
      try {
        const weights = await jsonRequest(`/api/coordinator/terms/${term.id}/grade-weights`, coordinator("PUT", { weights: { logs: 40, punctuality: 20, preparation: 20, conduct: 20 } }));
        assert.equal(weights.response.status, 200, JSON.stringify(weights.body));
        assert.deepEqual(weights.body.value, { logs: 40, punctuality: 20, preparation: 20, conduct: 20 });
      } finally {
        await pool.query(`UPDATE terms SET grade_weights = $2 WHERE id = $1`, [term.id, before === null ? null : JSON.stringify(before)]);
      }
    }
    assert.equal((await jsonRequest(`/api/coordinator/terms/999999/grade-weights`, coordinator("PUT", { weights: { logs: 25, punctuality: 25, preparation: 25, conduct: 25 } }))).response.status, 404);
    assert.equal((await jsonRequest(`/api/coordinator/terms/1/grade-weights`, coordinator("PUT", { weights: { logs: 50, punctuality: 25, preparation: 25, conduct: 25 } }))).response.status, 400);

    // Withdrawn: the student sees nothing again.
    const withdrawn = await jsonRequest(`/api/coordinator/students/${id}/grade/withdraw`, { method: "POST", headers: authHeaders(coordinatorToken) });
    assert.equal(withdrawn.response.status, 200);
    assert.deepEqual((await own()).body, { released: false });
    assert.equal((await jsonRequest(`/api/coordinator/students/${id}/grade/withdraw`, { method: "POST", headers: authHeaders(coordinatorToken) })).response.status, 404);

    // Who may: not a supervisor, not another student; the student only their own.
    const supervisor = await supervisorSession();
    assert.equal((await jsonRequest(`/api/coordinator/grade-sheet`, { headers: authHeaders(supervisor.token) })).response.status, 403);
    assert.equal((await jsonRequest(`/api/coordinator/students/${id}/instructor-evaluation`, jsonBody(supervisor.token, "PUT", { logs: 1, punctuality: 1, preparation: 1, conduct: 1 }))).response.status, 403);
    assert.equal((await jsonRequest(`/api/students/${id}/final-grade`, { headers: authHeaders(studentToken) })).response.status, 403);

    // Every change is in the audit log.
    const actions = (await pool.query(`SELECT action FROM audit_log WHERE entity_id = $1 OR action = 'grade.release' ORDER BY id`, [id])).rows.map((r) => r.action);
    for (const action of ["grade.instructor_create", "grade.instructor_edit", "grade.release", "grade.withdraw"]) assert.ok(actions.includes(action), action);
  } finally {
    await pool.query(`INSERT INTO ojt_settings (key, value, updated_by) VALUES ('grade_split_hte', '50', 'test') ON CONFLICT (key) DO UPDATE SET value = '50'`);
    await pool.query(`DELETE FROM notifications WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM final_evaluations WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM instructor_evaluations WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [id]);
    await pool.end();
  }
});

test("the instructor's suggestions count what was due and what was handed in, on time or not", async (t) => {
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { punctualitySuggestion, logsSuggestion } = require("../src/services/finalGrade.ts");
  const pool = localTestPool();
  const id = `SUGGEST-${Date.now().toString(36)}`.toUpperCase();
  await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, campus_id) VALUES ($1, $2, 'x', 'Made Up Suggest Trainee', TRUE, (SELECT id FROM campuses WHERE code = 'LN'))`, [id, `${id.toLowerCase()}@demo.invalid`]);
  try {
    // Two weeks ago: a Monday and Tuesday at work; a daily report for the Monday (on time) and none for the Tuesday;
    // that week's weekly report handed in a day late.
    const monday = (await pool.query(`SELECT (CURRENT_DATE - 14 - (EXTRACT(ISODOW FROM CURRENT_DATE)::int - 1))::date AS d`)).rows[0].d;
    const day = (offset) => new Date(monday.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
    for (const date of [day(0), day(1)]) {
      await pool.query(`INSERT INTO attendance (student_id, date, time_in, status) VALUES ($1, $2::date, $2::date + TIME '08:00', 'Verified')`, [id, date]);
    }
    await pool.query(`INSERT INTO daily_reports (student_id, report_date, summary, created_at) VALUES ($1, $2::date, 'Filed letters.', ($2::date + TIME '17:00') AT TIME ZONE 'Asia/Manila')`, [id, day(0)]);
    await pool.query(
      `INSERT INTO journals (student_id, week_start, activities, learnings, submitted_at) VALUES ($1, $2::date, 'Filing', 'Order', $2::date + 8 + TIME '09:00')`,
      [id, day(0)]
    );
    const logs = await logsSuggestion(pool, id);
    assert.deepEqual([logs.expected, logs.submitted, logs.score], [3, 2, 66.67], "2 days and 1 week expected; 1 day and 1 week handed in");
    const punctuality = await punctualitySuggestion(pool, id);
    assert.deepEqual([punctuality.counted, punctuality.on_time, punctuality.score], [2, 1, 50], "the daily report on time, the weekly one late");
  } finally {
    await pool.query(`DELETE FROM journals WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM daily_reports WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM attendance WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [id]);
    await pool.end();
  }
});

/*
| Phase 1.3: Host Training Establishments
*/

async function hteCompany(pool, stamp, fields) {
  const made = await jsonRequest("/api/coordinator/company-records", jsonBody(coordinatorToken, "POST", { name: `Made Up HTE ${stamp}`, ...fields }));
  assert.equal(made.response.status, 201, JSON.stringify(made.body));
  return made.body.company;
}

const hteStudent = (stamp, n, company) => ({
  student_id: `HTE-${stamp}-${n}`.toUpperCase(),
  email: `hte.${stamp}.${n}@demo.invalid`,
  password: "HtePass12345",
  name: `Made Up HTE Trainee ${n}`,
  company,
});

async function cleanHte(pool, stamp) {
  await pool.query(`DELETE FROM notifications WHERE student_id ILIKE $1`, [`HTE-${stamp}-%`]);
  await pool.query(`DELETE FROM students WHERE student_id ILIKE $1`, [`HTE-${stamp}-%`]);
  await pool.query(`DELETE FROM company_requests WHERE company_name ILIKE $1`, [`%${stamp}%`]);
  await pool.query(`DELETE FROM companies WHERE name ILIKE $1`, [`%${stamp}%`]);
}

test("slots are enforced when students race for the last one, on create, edit and import", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  try {
    const company = await hteCompany(pool, stamp, { slots: 1 });
    assert.equal(company.status, "approved", "a new company is approved unless it says otherwise");
    assert.equal(company.hte_type, "government");
    const create = (n) => jsonRequest("/api/coordinator/students", jsonBody(coordinatorToken, "POST", hteStudent(stamp, n, company.name)));
    // Two at once for one slot: one is placed, the other refused.
    const [first, second] = await Promise.all([create(1), create(2)]);
    const statuses = [first.response.status, second.response.status].sort();
    assert.deepEqual(statuses, [201, 409], JSON.stringify([first.body, second.body]));
    const refused = first.response.status === 409 ? first : second;
    assert.equal(refused.body.code, "NO_SLOTS");
    assert.match(refused.body.message, /no free slots/);
    const placed = await pool.query(`SELECT COUNT(*)::int AS n FROM students WHERE company_id = $1 AND is_active = TRUE`, [company.id]);
    assert.equal(placed.rows[0].n, 1, "nothing half-saved for the refused one");

    // A student with no company moved into the full one: refused, and kept as they were.
    const free = await jsonRequest("/api/coordinator/students", jsonBody(coordinatorToken, "POST", hteStudent(stamp, 3, null)));
    assert.equal(free.response.status, 201);
    const moved = await jsonRequest(`/api/coordinator/students/${free.body.student.student_id}`, jsonBody(coordinatorToken, "PUT", { company: company.name }));
    assert.equal(moved.response.status, 409);
    assert.equal(moved.body.code, "NO_SLOTS");
    assert.equal((await pool.query(`SELECT company FROM students WHERE student_id = $1`, [free.body.student.student_id])).rows[0].company, null);
    // An edit that leaves the company alone is not refused, even at a full company.
    const winner = first.response.status === 201 ? first.body.student : second.body.student;
    assert.equal((await jsonRequest(`/api/coordinator/students/${winner.student_id}`, jsonBody(coordinatorToken, "PUT", { name: "Made Up HTE Renamed", company: company.name }))).response.status, 200);

    // Import: the row that would overfill is reported, the others are made.
    const roomy = await hteCompany(pool, `${stamp}b`, { slots: null });
    const imported = await jsonRequest("/api/coordinator/students/import", jsonBody(coordinatorToken, "POST", {
      students: [
        { ...hteStudent(stamp, 4, company.name), password: undefined },
        { ...hteStudent(stamp, 5, roomy.name), password: undefined },
      ],
    }));
    assert.equal(imported.response.status, 201, JSON.stringify(imported.body));
    const rows = imported.body.results;
    assert.equal(rows[0].status, "error");
    assert.match(rows[0].message, /no free slots/);
    assert.equal(rows[1].status, "created", "no slots set: no limit");
  } finally {
    await cleanHte(pool, stamp);
    await pool.end();
  }
});

test("a private company is approved only after a passed screening, and only approved companies take students", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  try {
    const company = await hteCompany(pool, stamp, { hte_type: "private", slots: 5 });
    // Into screening, from the version read.
    const status = (body) => jsonRequest(`/api/coordinator/company-records/${company.id}/hte-status`, jsonBody(coordinatorToken, "PUT", body));
    assert.equal((await status({ status: "screening", expected_version: 99 })).body.code, "STALE");
    const toScreening = await status({ status: "screening", expected_version: company.version });
    assert.equal(toScreening.response.status, 200, JSON.stringify(toScreening.body));
    assert.equal(toScreening.body.old, "applied", "a private company starts unapproved");
    let version = toScreening.body.version;

    // Not approved: a student cannot be placed there.
    const placed = await jsonRequest("/api/coordinator/students", jsonBody(coordinatorToken, "POST", hteStudent(stamp, 1, company.name)));
    assert.equal(placed.response.status, 409);
    assert.equal(placed.body.code, "COMPANY_NOT_APPROVED");

    // Approving needs a screening that passed.
    const approve = () => status({ status: "approved", expected_version: version });
    assert.equal((await approve()).body.code, "SCREENING_REQUIRED");
    const screen = (decision, notes) =>
      jsonRequest(`/api/coordinator/company-records/${company.id}/screenings`, jsonBody(coordinatorToken, "POST", {
        screened_on: "2026-11-20", standing: 4, work_environment: 4, space_capacity: 3, safety: 5, safety_note: "Fire exits marked.", decision, notes,
      }));
    assert.equal((await screen("conditional")).response.status, 400, "conditions must be said");
    assert.equal((await jsonRequest(`/api/coordinator/company-records/${company.id}/screenings`, jsonBody(coordinatorToken, "POST", { screened_on: "2026-11-20", standing: 6 }))).response.status, 400);
    const failed = await screen("fail", "Too little space for interns.");
    assert.equal(failed.response.status, 201);
    assert.equal((await approve()).body.code, "SCREENING_REQUIRED", "a failed screening is not enough");
    // Edited to a pass, from its version.
    const edit = (expected) =>
      jsonRequest(`/api/coordinator/company-screenings/${failed.body.screening.id}`, jsonBody(coordinatorToken, "PUT", {
        screened_on: "2026-11-21", standing: 4, work_environment: 4, space_capacity: 4, safety: 5, decision: "pass", expected_version: expected,
      }));
    assert.equal((await edit(5)).body.code, "STALE");
    assert.equal((await edit(1)).response.status, 200);
    const listed = await jsonRequest(`/api/coordinator/company-records/${company.id}/screenings`, { headers: authHeaders(coordinatorToken) });
    assert.equal(listed.body.screenings[0].decision, "pass");
    const approved = await approve();
    assert.equal(approved.response.status, 200, JSON.stringify(approved.body));
    version = approved.body.version;
    assert.equal((await jsonRequest("/api/coordinator/students", jsonBody(coordinatorToken, "POST", hteStudent(stamp, 2, company.name)))).response.status, 201);
    // Suspended: no new placement.
    assert.equal((await status({ status: "suspended", expected_version: version })).response.status, 200);
    assert.equal((await jsonRequest("/api/coordinator/students", jsonBody(coordinatorToken, "POST", hteStudent(stamp, 3, company.name)))).body.code, "COMPANY_NOT_APPROVED");

    // The MOA: a PDF kept privately, opened by coordinators only, and its notarization.
    const form = new FormData();
    form.set("file", new Blob([sampleFiles.pdf], { type: "application/pdf" }), "moa.pdf");
    const upload = await fetch(new URL(`/api/coordinator/company-records/${company.id}/moa`, apiBaseUrl), { method: "POST", headers: authHeaders(coordinatorToken), body: form });
    assert.equal(upload.status, 201, await upload.clone().text());
    const opened = await fetch(new URL(`/api/coordinator/company-records/${company.id}/moa`, apiBaseUrl), { headers: authHeaders(coordinatorToken) });
    assert.equal(opened.status, 200);
    assert.match(Buffer.from(await opened.arrayBuffer()).toString("latin1"), /^%PDF/);
    assert.equal((await jsonRequest(`/api/coordinator/company-records/${company.id}/moa`, { headers: authHeaders(studentToken) })).response.status, 403);
    assert.equal((await jsonRequest(`/api/coordinator/company-records/${company.id}/moa-notarized`, jsonBody(coordinatorToken, "PUT", { notarized: true }))).response.status, 400);
    assert.equal((await jsonRequest(`/api/coordinator/company-records/${company.id}/moa-notarized`, jsonBody(coordinatorToken, "PUT", { notarized: true, notarized_on: "2026-11-18" }))).response.status, 200);
    const record = (await jsonRequest(`/api/coordinator/company-records/${company.id}/page`, { headers: authHeaders(coordinatorToken) })).body.company;
    assert.deepEqual([record.moa_notarized, record.moa_notarized_on, record.moa_file, record.status], [true, "2026-11-18", "moa.pdf", "suspended"]);
    // The screening is removed; the audit log has every step.
    assert.equal((await jsonRequest(`/api/coordinator/company-screenings/${failed.body.screening.id}`, { method: "DELETE", headers: authHeaders(coordinatorToken) })).response.status, 200);
    const actions = (await pool.query(`SELECT action FROM audit_log WHERE entity_id = $1 AND entity_type = 'company'`, [String(company.id)])).rows.map((row) => row.action);
    for (const action of ["company.status", "company.screening", "company.screening_edit", "company.moa_upload", "company.moa_view", "company.moa_notarized"]) {
      assert.ok(actions.includes(action), `${action} in ${actions.join(", ")}`);
    }
    // A supervisor or student cannot change any of it.
    const supervisor = await supervisorSession();
    assert.equal((await jsonRequest(`/api/coordinator/company-records/${company.id}/hte-status`, jsonBody(supervisor.token, "PUT", { status: "approved", expected_version: 1 }))).response.status, 403);
  } finally {
    await pool.query(`DELETE FROM company_screenings WHERE company_id IN (SELECT id FROM companies WHERE name ILIKE $1)`, [`%${stamp}%`]);
    await cleanHte(pool, stamp);
    await pool.end();
  }
});

test("a student suggests an agency; approving it makes the company, in screening", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  try {
    const suggest = (token, body) => jsonRequest("/api/company-requests", jsonBody(token, "POST", body));
    assert.equal((await suggest(studentToken, { company_name: `Agency ${stamp}`, reason: "short" })).response.status, 400);
    const sent = await suggest(studentToken, { company_name: `Made Up Agency ${stamp}`, reason: "They took two interns from our block last year.", contact: "Made Up Contact" });
    assert.equal(sent.response.status, 201, JSON.stringify(sent.body));
    assert.equal(sent.body.request.status, "submitted");
    assert.equal(sent.body.request.hte_type, "private");
    const mine = await jsonRequest(`/api/students/${student.student_id}/company-requests`, { headers: authHeaders(studentToken) });
    assert.ok(mine.body.requests.some((row) => row.id === sent.body.request.id));
    const supervisor = await supervisorSession();
    assert.equal((await suggest(supervisor.token, { company_name: "x y", reason: "A supervisor cannot do this." })).response.status, 403);

    const listed = await jsonRequest("/api/coordinator/company-requests", { headers: authHeaders(coordinatorToken) });
    const row = listed.body.requests.find((item) => item.id === sent.body.request.id);
    assert.ok(row);
    assert.ok(row.requested_by_name, "who suggested it is named");
    const decide = (body) => jsonRequest(`/api/coordinator/company-requests/${row.id}/decision`, jsonBody(coordinatorToken, "PUT", body));
    assert.equal((await decide({ decision: "approve", expected_version: 7 })).body.code, "STALE");
    assert.equal((await decide({ decision: "reject", expected_version: 1 })).response.status, 400, "a rejection needs a note");
    const screening = await decide({ decision: "screening", expected_version: 1 });
    assert.equal(screening.body.request.status, "screening");
    const approved = await decide({ decision: "approve", expected_version: 2 });
    assert.equal(approved.response.status, 200, JSON.stringify(approved.body));
    const company = (await pool.query(`SELECT status, hte_type FROM companies WHERE id = $1`, [approved.body.company_id])).rows[0];
    assert.deepEqual(company, { status: "screening", hte_type: "private" });
    assert.equal((await decide({ decision: "reject", note: "Too late.", expected_version: 3 })).response.status, 409, "already decided");
    const told = await pool.query(`SELECT 1 FROM notifications WHERE student_id = $1 AND title = 'Your agency suggestion was accepted'`, [student.student_id]);
    assert.ok(told.rows.length >= 1);

    // A coordinator records one too; a second one with a recorded name cannot be approved.
    const coordinatorRequest = await suggest(coordinatorToken, { company_name: `Made Up Agency ${stamp}`, hte_type: "university", reason: "The campus library takes interns every term." });
    assert.equal(coordinatorRequest.response.status, 201);
    const twice = await jsonRequest(`/api/coordinator/company-requests/${coordinatorRequest.body.request.id}/decision`, jsonBody(coordinatorToken, "PUT", { decision: "approve", expected_version: 1 }));
    assert.equal(twice.body.code, "COMPANY_EXISTS");
  } finally {
    await pool.query(`DELETE FROM notifications WHERE student_id = $1 AND title LIKE 'Your agency suggestion%'`, [student.student_id]);
    await cleanHte(pool, stamp);
    await pool.end();
  }
});

/*
| Phase 1.4: overtime and the 8-hour day
*/

test("the day's verdict says where credit stops: the scheduled end, or nowhere on a day with no rules", () => {
  require("tsx/cjs");
  const { planDay, judgeTimeIn } = require("../src/services/dayRules.ts");
  const plan = planDay("2026-11-23", { start: "08:00", end: "17:00" }, null);
  const verdict = judgeTimeIn(plan, new Date("2026-11-23T00:05:00Z"));
  assert.equal(verdict.ok, true);
  assert.equal(verdict.creditedUntil.toISOString(), "2026-11-23T09:00:00.000Z", "17:00 in the Philippines");
  const free = judgeTimeIn(planDay("2026-11-22", null, null), new Date("2026-11-22T00:05:00Z"));
  assert.equal(free.creditedUntil, null);
});

/** Monday (YYYY-MM-DD) of the ISO week `weeks` from now, in the Philippines. */
function mondayIn(weeks) {
  const today = new Date(Date.now() + 8 * 3_600_000);
  const day = (today.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - day + weeks * 7)).toISOString().slice(0, 10);
}
const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

test("overtime: asked for before the day, approved within the week's limit, with the right checks", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const supervisor = await supervisorSession();
  const ask = (body) => jsonRequest(`/api/students/${student.student_id}/overtime`, jsonBody(studentToken, "POST", body));
  const monday = mondayIn(5);
  // The demo trainee's supervisor decides; set it so for the test, and back after.
  const before = (await pool.query(`SELECT supervisor_id FROM students WHERE student_id = $1`, [student.student_id])).rows[0].supervisor_id;
  try {
    await pool.query(`UPDATE students SET supervisor_id = $2 WHERE student_id = $1`, [student.student_id, supervisor.supervisor.supervisor_id]);

    assert.equal((await ask({ work_date: "2020-01-06", planned_start: "17:00", planned_end: "19:00", reason: "Inventory count." })).response.status, 400, "not after the day");
    assert.equal((await ask({ work_date: monday, planned_start: "19:00", planned_end: "17:00", reason: "Inventory count." })).response.status, 400);
    assert.equal((await ask({ work_date: monday, planned_start: "17:00", planned_end: "19:00", reason: "x" })).response.status, 400);
    const made = [];
    for (const offset of [0, 1, 2]) {
      const sent = await ask({ work_date: addDays(monday, offset), planned_start: "17:00", planned_end: "19:00", reason: "Year-end inventory count." });
      assert.equal(sent.response.status, 201, JSON.stringify(sent.body));
      made.push(sent.body.request);
    }
    assert.equal((await ask({ work_date: monday, planned_start: "17:00", planned_end: "20:00", reason: "Again the same day." })).body.code, "ONE_A_DAY");
    const nextWeek = await ask({ work_date: addDays(monday, 7), planned_start: "17:00", planned_end: "18:30", reason: "The audit continues." });
    assert.equal(nextWeek.response.status, 201);

    const decide = (request, body, token = supervisor.token) => jsonRequest(`/api/supervisor/overtime/${request.id}/decision`, jsonBody(token, "PUT", body));
    assert.equal((await decide(made[0], { decision: "approve" })).body.code, "STALE", "the version is needed");
    assert.equal((await decide(made[0], { decision: "reject", expected_version: 1 })).response.status, 400, "a rejection needs a note");
    assert.equal((await decide(made[0], { decision: "approve", expected_version: 1 })).response.status, 200);
    assert.equal((await decide(made[1], { decision: "approve", expected_version: 1 })).response.status, 200);
    const third = await decide(made[2], { decision: "approve", expected_version: 1 });
    assert.equal(third.response.status, 409, "the third in one week is over the limit of 2");
    assert.equal(third.body.code, "OVERTIME_LIMIT");
    assert.equal((await decide(nextWeek.body.request, { decision: "approve", expected_version: 1 })).response.status, 200, "the next week has its own limit");
    assert.equal((await decide(made[2], { decision: "reject", note: "Two is enough this week.", expected_version: 1 })).response.status, 200);
    assert.equal((await decide(made[2], { decision: "approve", expected_version: 2 })).response.status, 409, "decided already");

    // The limit is an OJT rule: at 3 the third could have been approved.
    assert.equal((await jsonRequest("/api/coordinator/ojt-settings/overtime_max_per_week", jsonBody(coordinatorToken, "PUT", { value: 8 }))).response.status, 400);

    // The trainee's view: this week's count and their requests; a cancel before the day.
    const mine = await jsonRequest(`/api/students/${student.student_id}/overtime`, { headers: authHeaders(studentToken) });
    assert.equal(mine.body.week.limit, 2);
    assert.ok(mine.body.requests.some((row) => row.id === made[0].id && row.status === "approved"));
    assert.equal((await jsonRequest(`/api/students/${student.student_id}/overtime/${made[0].id}/cancel`, { method: "POST", headers: authHeaders(studentToken) })).response.status, 200);
    const approved = await jsonRequest(`/api/overtime/student/${student.student_id}/approved`, { headers: authHeaders(coordinatorToken) });
    assert.deepEqual(approved.body.overtime.map((row) => row.work_date), [addDays(monday, 1), addDays(monday, 7)]);
    // Someone else's.
    assert.equal((await jsonRequest(`/api/students/${student.student_id}/overtime`, { headers: authHeaders(supervisor.token) })).response.status, 403);
    const audit = (await pool.query(`SELECT action FROM audit_log WHERE action LIKE 'overtime.%' AND entity_id = $1`, [String(student.student_id).trim()])).rows.map((row) => row.action);
    for (const action of ["overtime.request", "overtime.approve", "overtime.rejected"]) assert.ok(audit.includes(action), action);
  } finally {
    await pool.query(`DELETE FROM overtime_requests WHERE student_id = $1 AND work_date >= $2::date`, [student.student_id, monday]);
    await pool.query(`UPDATE students SET supervisor_id = $2 WHERE student_id = $1`, [student.student_id, before]);
    await pool.end();
  }
});

test("credited hours stop at the scheduled end, run to an approved overtime end, and logs from before stay as they were", async (t) => {
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { storedLogHoursSql } = require("../src/services/creditedHours.ts");
  const pool = localTestPool();
  const id = `OT-${Date.now().toString(36)}`.toUpperCase();
  await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, campus_id) VALUES ($1, $2, 'x', 'Made Up Overtime Trainee', TRUE, (SELECT id FROM campuses WHERE code = 'LN'))`, [id, `${id.toLowerCase()}@demo.invalid`]);
  const day = "2026-10-14";
  // 08:00 to 19:00 with lunch 12:00 to 13:00: 10 hours on the clock.
  const log = async (date, creditedUntil, status = "Pending") =>
    (await pool.query(
      `INSERT INTO attendance (student_id, date, time_in, break_time, break_end_time, time_out, status, credited_from, credited_until)
       VALUES ($1, $2::date, $2::date + TIME '08:00', $2::date + TIME '12:00', $2::date + TIME '13:00', $2::date + TIME '19:00', $3,
               $2::date + TIME '08:00', $4::timestamp) RETURNING id`,
      [id, date, status, creditedUntil]
    )).rows[0].id;
  const hoursOf = async (logId) => Number((await pool.query(`SELECT ${storedLogHoursSql("a")} AS h FROM attendance a WHERE a.id = $1`, [logId])).rows[0].h);
  try {
    const capped = await log(day, `${day} 17:00`);
    assert.equal(await hoursOf(capped), 8, "stops at the scheduled 17:00");
    const old = await log("2026-10-13", null);
    assert.equal(await hoursOf(old), 10, "a log from before migration 084 counts as it always did");

    // Approved overtime until 18:30 that day: credit runs to it.
    await pool.query(
      `INSERT INTO overtime_requests (student_id, work_date, planned_start, planned_end, reason, status) VALUES ($1, $2, '17:00', '18:30', 'Inventory count.', 'approved')`,
      [id, day]
    );
    assert.equal(await hoursOf(capped), 9.5);
    // Overtime past the time-out does not add hours: the time-out still ends the day.
    await pool.query(`UPDATE overtime_requests SET planned_end = '21:00' WHERE student_id = $1`, [id]);
    assert.equal(await hoursOf(capped), 10);
    // Pending or rejected overtime does not count.
    await pool.query(`UPDATE overtime_requests SET status = 'pending' WHERE student_id = $1`, [id]);
    assert.equal(await hoursOf(capped), 8);
  } finally {
    await pool.query(`DELETE FROM overtime_requests WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM attendance WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [id]);
    await pool.end();
  }
});

test("approving overtime works out a finished day again, but never a verified one or one from before", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const supervisor = await supervisorSession();
  const bcrypt = require("bcryptjs");
  const id = `OTA-${Date.now().toString(36)}`.toUpperCase();
  const email = `${id.toLowerCase()}@demo.invalid`;
  await pool.query(
    `INSERT INTO students (student_id, email, password, name, is_active, must_change_password, supervisor_id, campus_id) VALUES ($1, $2, $3, 'Made Up Overtime Intern', TRUE, FALSE, $4, (SELECT id FROM campuses WHERE code = 'LN'))`,
    [id, email, await bcrypt.hash("OvertimePass123", 4), supervisor.supervisor.supervisor_id]
  );
  try {
    const trainee = await login("student", email, "OvertimePass123");
    // Today: a finished pending day, capped at 17:00 (8 h of 10 on the clock).
    const today = (await pool.query(`SELECT CURRENT_DATE::text AS d`)).rows[0].d;
    const made = (await pool.query(
      `INSERT INTO attendance (student_id, date, time_in, break_time, break_end_time, time_out, status, credited_from, credited_until, hours)
       VALUES ($1, $2::date, $2::date + TIME '08:00', $2::date + TIME '12:00', $2::date + TIME '13:00', $2::date + TIME '19:00', 'Pending',
               $2::date + TIME '08:00', $2::date + TIME '17:00', 8) RETURNING id`,
      [id, today]
    )).rows[0].id;
    const asked = await jsonRequest(`/api/students/${id}/overtime`, jsonBody(trainee.token, "POST", { work_date: today, planned_start: "17:00", planned_end: "19:00", reason: "Stayed for the delivery." }));
    assert.equal(asked.response.status, 201, JSON.stringify(asked.body));
    // The supervisor's list has it, waiting, with the week's count; no form was attached.
    const listed = await jsonRequest("/api/supervisor/overtime", { headers: authHeaders(supervisor.token) });
    const row = listed.body.requests.find((item) => item.id === asked.body.request.id);
    assert.deepEqual([row.status, row.student_name, row.approved_that_week, listed.body.limit], ["pending", "Made Up Overtime Intern", 0, 2]);
    assert.equal((await jsonRequest(`/api/overtime/${asked.body.request.id}/form`, { headers: authHeaders(supervisor.token) })).response.status, 404);
    assert.equal((await jsonRequest(`/api/overtime/${asked.body.request.id}/form`, { headers: authHeaders(studentToken) })).response.status, 404, "another trainee is told nothing");
    const approved = await jsonRequest(`/api/supervisor/overtime/${asked.body.request.id}/decision`, jsonBody(supervisor.token, "PUT", { decision: "approve", expected_version: 1 }));
    assert.equal(approved.response.status, 200, JSON.stringify(approved.body));
    assert.equal(Number((await pool.query(`SELECT hours FROM attendance WHERE id = $1`, [made])).rows[0].hours), 10, "the day now counts to 19:00");

    // Verified, then the overtime taken back and given again: the verified hours stay.
    await pool.query(`UPDATE attendance SET status = 'Verified', hours = 10 WHERE id = $1`, [made]);
    await pool.query(`UPDATE overtime_requests SET status = 'cancelled' WHERE student_id = $1`, [id]);
    const again = await jsonRequest(`/api/students/${id}/overtime`, jsonBody(trainee.token, "POST", { work_date: today, planned_start: "17:00", planned_end: "18:00", reason: "Stayed again for the delivery." }));
    await jsonRequest(`/api/supervisor/overtime/${again.body.request.id}/decision`, jsonBody(supervisor.token, "PUT", { decision: "approve", expected_version: 1 }));
    assert.equal(Number((await pool.query(`SELECT hours FROM attendance WHERE id = $1`, [made])).rows[0].hours), 10, "a verified day is never worked out again");
    // Another supervisor cannot decide it.
    assert.equal((await jsonRequest(`/api/supervisor/overtime/${again.body.request.id}/decision`, jsonBody(coordinatorToken, "PUT", { decision: "reject", note: "No." }))).response.status, 403);
  } finally {
    await pool.query(`DELETE FROM overtime_requests WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM attendance WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM notifications WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [id]);
    await pool.end();
  }
});

/*
| Phase 1.8: privacy and offline hygiene
*/

test("the privacy notice names health and clearance documents, the optional details and the planned location check, and asks again", () => {
  require("tsx/cjs");
  const { PRIVACY_NOTICE } = require("../src/services/privacy.ts");
  const headings = PRIVACY_NOTICE.sections.map((section) => section.heading);
  for (const heading of ["Health and clearance documents", "Optional personal details", "Where you are when you time in"]) {
    assert.ok(headings.includes(heading), heading);
  }
  const text = JSON.stringify(PRIVACY_NOTICE.sections);
  assert.match(text, /your company supervisor cannot/);
  assert.match(text, /never shown in your album, in previews or in exports/);
  assert.equal(PRIVACY_NOTICE.placeholder, true, "the university's wording is still to come");
  assert.match(text, /\[CONTACT OF THE UNIVERSITY'S DATA PROTECTION OFFICER TO BE ADDED\.\]/);
});

test("production warns the office and the administrator of missing privacy settings, and only production", async () => {
  require("tsx/cjs");
  const { privacyWarnings } = require("../src/services/systemStatus.ts");
  assert.deepEqual(privacyWarnings({ NODE_ENV: "development" }), { production: false, warnings: [] });
  const bare = privacyWarnings({ NODE_ENV: "production" });
  assert.equal(bare.production, true);
  assert.equal(bare.warnings.length, 3, "consent, photo retention and the placeholder notice");
  assert.match(bare.warnings.join(" "), /PRIVACY_CONSENT_REQUIRED/);
  assert.match(bare.warnings.join(" "), /PHOTO_RETENTION_DAYS/);
  const set = privacyWarnings({ NODE_ENV: "production", PRIVACY_CONSENT_REQUIRED: "true", PHOTO_RETENTION_DAYS: "90" });
  assert.deepEqual(set.warnings.length, 1, "the placeholder notice stays until the university's text");

  const asked = await jsonRequest("/api/privacy/warnings", { headers: authHeaders(coordinatorToken) });
  assert.equal(asked.response.status, 200);
  assert.equal(asked.body.production, false, "the test server is not production");
  assert.equal((await jsonRequest("/api/privacy/warnings", { headers: authHeaders(studentToken) })).response.status, 403);
});

/*
| Phase 1, after /code-review
*/

test("a break after the scheduled end takes nothing off the credited hours; one inside them does", async (t) => {
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { storedLogHoursSql } = require("../src/services/creditedHours.ts");
  const pool = localTestPool();
  const id = `BRK-${Date.now().toString(36)}`.toUpperCase();
  await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, campus_id) VALUES ($1, $2, 'x', 'Made Up Break Trainee', TRUE, (SELECT id FROM campuses WHERE code = 'LN'))`, [id, `${id.toLowerCase()}@demo.invalid`]);
  const log = async (date, breakStart, breakEnd, creditedUntil) =>
    (await pool.query(
      `INSERT INTO attendance (student_id, date, time_in, break_time, break_end_time, time_out, status, credited_from, credited_until)
       VALUES ($1, $2::date, $2::date + TIME '08:00', $2::date + $3::time, $2::date + $4::time, $2::date + TIME '19:00', 'Pending', $2::date + TIME '08:00', $5::timestamp)
       RETURNING id`,
      [id, date, breakStart, breakEnd, creditedUntil]
    )).rows[0].id;
  const hoursOf = async (logId) => Number((await pool.query(`SELECT ${storedLogHoursSql("a")} AS h FROM attendance a WHERE a.id = $1`, [logId])).rows[0].h);
  try {
    assert.equal(await hoursOf(await log("2026-10-05", "17:30", "18:00", "2026-10-05 17:00")), 9, "the break after 17:00 was never counted");
    assert.equal(await hoursOf(await log("2026-10-06", "16:30", "17:30", "2026-10-06 17:00")), 8.5, "only its half inside the shift is taken off");
    assert.equal(await hoursOf(await log("2026-10-07", "17:30", "18:00", null)), 10.5, "a log from before keeps the whole break off, as it always did");
  } finally {
    await pool.query(`DELETE FROM attendance WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [id]);
    await pool.end();
  }
});

test("a private company never starts approved, loses its approval when made private unscreened, and when its only passed screening goes", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  try {
    const made = await jsonRequest("/api/coordinator/company-records", jsonBody(coordinatorToken, "POST", { name: `Made Up Private ${stamp}`, hte_type: "private" }));
    assert.equal(made.response.status, 201);
    assert.equal(made.body.company.status, "applied", "a new private company waits for its screening");
    const government = await jsonRequest("/api/coordinator/company-records", jsonBody(coordinatorToken, "POST", { name: `Made Up Office ${stamp}` }));
    assert.equal(government.body.company.status, "approved");
    const madePrivate = await jsonRequest(`/api/coordinator/company-records/${government.body.company.id}`, jsonBody(coordinatorToken, "PUT", { name: `Made Up Office ${stamp}`, hte_type: "private" }));
    assert.equal(madePrivate.body.company.status, "screening", "made private with no passed screening");

    // Screened, approved, then its only passed screening removed: back to screening.
    const id = government.body.company.id;
    const screened = await jsonRequest(`/api/coordinator/company-records/${id}/screenings`, jsonBody(coordinatorToken, "POST", {
      screened_on: "2026-11-20", standing: 4, work_environment: 4, space_capacity: 4, safety: 4, decision: "pass",
    }));
    const approved = await jsonRequest(`/api/coordinator/company-records/${id}/hte-status`, jsonBody(coordinatorToken, "PUT", { status: "approved", expected_version: madePrivate.body.company.version }));
    assert.equal(approved.response.status, 200, JSON.stringify(approved.body));
    const removed = await jsonRequest(`/api/coordinator/company-screenings/${screened.body.screening.id}`, { method: "DELETE", headers: authHeaders(coordinatorToken) });
    assert.match(removed.body.message, /back to screening/);
    assert.equal((await pool.query(`SELECT status FROM companies WHERE id = $1`, [id])).rows[0].status, "screening");
  } finally {
    await pool.query(`DELETE FROM companies WHERE name ILIKE $1`, [`%${stamp}%`]);
    await pool.end();
  }
});

test("a new or reactivated Director or administrator account is told to the rest of the office, not to itself or the one who acted", async (t) => {
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { tellTheOffice } = require("../src/services/adminAccounts.ts");
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const stamp = Date.now().toString(36).toUpperCase();
  const ids = { actor: `ADM-OA-${stamp}`, other: `ADM-OB-${stamp}`, director: `DIR-OD-${stamp}`, made: `DIR-OM-${stamp}` };
  const hash = await bcrypt.hash("OversightPass123", 4);
  // Others already active on this database are told too; only these four are checked.
  await pool.query(
    `INSERT INTO system_admins (admin_id, email, password, name, must_change_password) VALUES ($1, $2, $5, 'Made Up Acting Admin', FALSE), ($3, $4, $5, 'Made Up Other Admin', FALSE)`,
    [ids.actor, `${ids.actor.toLowerCase()}@demo.invalid`, ids.other, `${ids.other.toLowerCase()}@demo.invalid`, hash]
  );
  await pool.query(
    `INSERT INTO directors (director_id, email, password, name, must_change_password) VALUES ($1, $2, $5, 'Made Up Director', FALSE), ($3, $4, $5, 'Made Up New Director', FALSE)`,
    [ids.director, `${ids.director.toLowerCase()}@demo.invalid`, ids.made, `${ids.made.toLowerCase()}@demo.invalid`, hash]
  );
  try {
    const notified = [];
    const mailed = [];
    const deps = {
      pool,
      notify: async (recipient, title, message) => notified.push({ ...recipient, title, message }),
      send: async (email) => mailed.push(email),
      emailConfigured: () => true,
      siteAddress: () => "https://internet.example.invalid",
    };
    await tellTheOffice(deps, { what: "made", kind: "director", account: { id: ids.made, name: "Made Up New Director" }, actor: { id: ids.actor } });
    const who = notified.map((item) => `${item.role}:${item.id}`);
    assert.ok(who.includes(`admin:${ids.other}`), "the other administrator");
    assert.ok(who.includes(`director:${ids.director}`), "the Director");
    assert.ok(!who.includes(`admin:${ids.actor}`), "not the administrator who acted");
    assert.ok(!who.includes(`director:${ids.made}`), "not the new account itself");
    const note = notified.find((item) => item.id === ids.director);
    assert.equal(note.title, "New OJT Director account");
    assert.match(note.message, /Made Up Acting Admin \(administrator ADM-OA-.+\) made the OJT Director account of Made Up New Director/);
    assert.ok(mailed.some((email) => email.to === `${ids.director.toLowerCase()}@demo.invalid`), "and by email");
    // Without email: only in the app.
    mailed.length = 0;
    await tellTheOffice({ ...deps, emailConfigured: () => false }, { what: "reactivated", kind: "admin", account: { id: ids.other, name: "Made Up Other Admin" }, actor: { id: ids.actor } });
    assert.equal(mailed.length, 0);

    // Through the route: reactivating a Director tells the others in the app.
    await pool.query(`UPDATE directors SET is_active = FALSE WHERE director_id = $1`, [ids.made]);
    const signIn = await jsonRequest("/api/login/admin", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: `${ids.actor.toLowerCase()}@demo.invalid`, password: "OversightPass123" }) });
    const back = await jsonRequest(`/api/admin/accounts/director/${ids.made}`, jsonBody(signIn.body.token, "POST", { action: "reactivate" }));
    assert.equal(back.response.status, 200, JSON.stringify(back.body));
    const rows = (await pool.query(`SELECT director_id, admin_id, title FROM notifications WHERE title = 'OJT Director account reactivated' AND (director_id = $1 OR admin_id = $2 OR admin_id = $3)`, [ids.director, ids.other, ids.actor])).rows;
    assert.ok(rows.some((row) => row.director_id === ids.director));
    assert.ok(rows.some((row) => row.admin_id === ids.other));
    assert.ok(!rows.some((row) => row.admin_id === ids.actor));
    const listed = await jsonRequest(`/api/notifications/admin/${ids.other}`, { headers: authHeaders((await jsonRequest("/api/login/admin", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: `${ids.other.toLowerCase()}@demo.invalid`, password: "OversightPass123" }) })).body.token) });
    assert.ok(JSON.stringify(listed.body).includes("OJT Director account reactivated"), "the administrator sees it in their notifications");
  } finally {
    await pool.query(`DELETE FROM notifications WHERE director_id = ANY($1::text[]) OR admin_id = ANY($1::text[])`, [Object.values(ids)]);
    await pool.query(`DELETE FROM system_admins WHERE admin_id = ANY($1::text[])`, [Object.values(ids)]);
    await pool.query(`DELETE FROM directors WHERE director_id = ANY($1::text[])`, [Object.values(ids)]);
    await pool.end();
  }
});

/*
| Phase 2.1: the geofence at time-in, by distance only
*/

test("the geofence: distance only, inside, outside, denied, no point, and off", async (t) => {
  require("tsx/cjs");
  const geo = require("../src/services/geofence.ts");
  // A point in Lingayen, and one about 1.1 km east of it.
  const capitol = { latitude: 16.020833, longitude: 120.231944 };
  const near = geo.distanceMeters(capitol, { latitude: 16.021, longitude: 120.232 });
  assert.ok(near > 10 && near < 30, `${near}`);
  const far = geo.distanceMeters(capitol, { latitude: 16.020833, longitude: 120.242222 });
  assert.ok(far > 1000 && far < 1200, `${far}`);
  assert.equal(geo.roundTo10(1099.4), 1100);
  assert.deepEqual(geo.readFence({ latitude: "16.020833", longitude: 120.231944 }), { latitude: 16.020833, longitude: 120.231944, radius_m: 200 });
  assert.match(geo.readFence({ latitude: 91, longitude: 0 }).problem, /not a place on Earth/);
  assert.match(geo.readFence({ latitude: 16 }).problem, /both/);
  assert.match(geo.readFence({ latitude: 16, longitude: 120, radius_m: 5 }).problem, /20 to 5000/);
  assert.deepEqual(geo.readFence({ latitude: null, longitude: null }), { latitude: null, longitude: null, radius_m: 200 });

  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const sid = `GEO-${stamp}`.toUpperCase();
  const companyName = `Made Up Capitol ${stamp}`;
  const company = await jsonRequest("/api/coordinator/company-records", jsonBody(coordinatorToken, "POST", { name: companyName }));
  await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, company, campus_id) VALUES ($1, $2, 'x', 'Made Up Geo Trainee', TRUE, $3, (SELECT id FROM campuses WHERE code = 'LN'))`, [sid, `${sid.toLowerCase()}@demo.invalid`, companyName]);
  const setMode = (value) => pool.query(`INSERT INTO ojt_settings (key, value, updated_by) VALUES ('geofence_mode', $1, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [value]);
  try {
    // Off: nothing asked, nothing kept.
    await setMode("off");
    assert.equal(await geo.judgeGeo(pool, sid, { latitude: capitol.latitude, longitude: capitol.longitude }, "online"), null);

    // Record: a company with no point says so and asks for no review.
    await setMode("record");
    assert.deepEqual(await geo.judgeGeo(pool, sid, { latitude: 16, longitude: 120 }, "online"), { status: "no_fence", distance_m: null, source: "server", needs_review: false });
    // The coordinator sets the point; a supervisor cannot.
    const supervisor = await supervisorSession();
    assert.equal((await jsonRequest(`/api/coordinator/company-records/${company.body.company.id}/geofence`, jsonBody(supervisor.token, "PUT", { latitude: 1, longitude: 1 }))).response.status, 403);
    const set = await jsonRequest(`/api/coordinator/company-records/${company.body.company.id}/geofence`, jsonBody(coordinatorToken, "PUT", { ...capitol, radius_m: 200 }));
    assert.equal(set.response.status, 200, JSON.stringify(set.body));
    assert.equal((await jsonRequest(`/api/coordinator/company-records/${company.body.company.id}/geofence`, jsonBody(coordinatorToken, "PUT", { latitude: 200, longitude: 1 }))).response.status, 400);

    const inside = await geo.judgeGeo(pool, sid, { latitude: "16.021", longitude: "120.232" }, "online");
    assert.deepEqual([inside.status, inside.distance_m, inside.needs_review], ["inside", 20, false]);
    const outside = await geo.judgeGeo(pool, sid, { latitude: 16.020833, longitude: 120.242222 }, "online");
    assert.deepEqual([outside.status, outside.distance_m % 10, outside.needs_review], ["outside", 0, false], "record mode keeps it and asks for no review");
    assert.deepEqual(await geo.judgeGeo(pool, sid, { location: "denied" }, "online"), { status: "denied", distance_m: null, source: "server", needs_review: false });

    // Review outside: outside, denied and no fix wait for the supervisor; inside does not.
    await setMode("review_outside");
    assert.equal((await geo.judgeGeo(pool, sid, { latitude: 16.020833, longitude: 120.242222 }, "online")).needs_review, true);
    assert.equal((await geo.judgeGeo(pool, sid, { location: "denied" }, "online")).needs_review, true);
    assert.equal((await geo.judgeGeo(pool, sid, {}, "online")).status, "unavailable");
    assert.equal((await geo.judgeGeo(pool, sid, { latitude: 16.021, longitude: 120.232 }, "online")).needs_review, false);
    // Offline: the phone's distance, kept as the phone's, rounded.
    assert.deepEqual(await geo.judgeGeo(pool, sid, { geo_status: "outside", geo_distance_m: "1234" }, "offline"), { status: "outside", distance_m: 1230, source: "phone", needs_review: true });

    // The student's own fence: the rule and the point, for the phone.
    const bcrypt = require("bcryptjs");
    await pool.query(`UPDATE students SET password = $2, must_change_password = FALSE WHERE student_id = $1`, [sid, await bcrypt.hash("GeoPass12345", 4)]);
    const trainee = await login("student", `${sid.toLowerCase()}@demo.invalid`, "GeoPass12345");
    const mine = await jsonRequest(`/api/students/${sid}/geofence`, { headers: authHeaders(trainee.token) });
    assert.deepEqual(mine.body, { mode: "review_outside", fence: { ...capitol, radius_m: 200 } });
    assert.equal((await jsonRequest(`/api/students/${sid}/geofence`, { headers: authHeaders(studentToken) })).response.status, 403);

    // Through the offline time-in: only the distance is kept, and the day waits for the supervisor.
    const sent = await jsonRequest("/api/attendance/offline-time-in", jsonBody(trainee.token, "POST", {
      occurred_at: new Date(Date.now() - 5 * 60_000).toISOString(),
      client_request_id: `geo-${stamp}`,
      geo_status: "outside",
      geo_distance_m: 1234,
      latitude: 16.02,
      longitude: 120.24,
    }));
    assert.equal(sent.response.status, 201, JSON.stringify(sent.body));
    const kept = (await pool.query(`SELECT * FROM attendance WHERE id = $1`, [sent.body.attendance.id])).rows[0];
    assert.deepEqual([kept.geo_status, kept.geo_distance_m, kept.geo_source, kept.geo_needs_review], ["outside", 1230, "phone", true]);
    assert.equal(Object.keys(kept).some((key) => /^(latitude|longitude|lat|lng|coordinates?)$/i.test(key)), false, "no coordinates are kept on the log");
  } finally {
    await pool.query(`INSERT INTO ojt_settings (key, value, updated_by) VALUES ('geofence_mode', 'off', 'test') ON CONFLICT (key) DO UPDATE SET value = 'off'`);
    await pool.query(`DELETE FROM attendance WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM notifications WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM companies WHERE name = $1`, [companyName]);
    await pool.end();
  }
});

test("a day outside the area with the rule on review_outside does not count by itself", () => {
  require("tsx/cjs");
  const { cleanLogSql } = require("../src/services/autoCount.ts");
  assert.match(cleanLogSql("a", "FALSE", 16), /COALESCE\(a\.geo_needs_review, FALSE\) = FALSE/);
});

/*
| Phase 2.2: students choose their agency in a window; the coordinator assigns
*/

test("agency choices: the window, what may be chosen, ranking, a full company, and assignment", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const bcrypt = require("bcryptjs");
  const stamp = Date.now().toString(36);
  const sid = `CHO-${stamp}`.toUpperCase();
  const otherId = `CHF-${stamp}`.toUpperCase();
  const names = { open: `Made Up Open Office ${stamp}`, any: `Made Up Any Office ${stamp}`, other: `Made Up Other Program ${stamp}`, applied: `Made Up Applied ${stamp}`, full: `Made Up Full Office ${stamp}` };
  const [mine, theirs] = (await pool.query(`SELECT id FROM programs ORDER BY id LIMIT 2`)).rows.map((row) => row.id);
  assert.ok(mine && theirs, "two programs to test with");
  const termId = (await pool.query(`INSERT INTO terms (name, start_date, end_date) VALUES ($1, CURRENT_DATE, CURRENT_DATE + 90) RETURNING id`, [`Choice test ${stamp}`])).rows[0].id;
  const company = async (name, status, slots) => (await pool.query(`INSERT INTO companies (name, status, slots) VALUES ($1, $2, $3) RETURNING id`, [name, status, slots])).rows[0].id;
  const ids = {
    open: await company(names.open, "approved", 1),
    any: await company(names.any, "approved", null),
    other: await company(names.other, "approved", 5),
    applied: await company(names.applied, "applied", 5),
    full: await company(names.full, "approved", 1),
  };
  const supervisor = await supervisorSession();
  try {
    await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, must_change_password, term_id, program_id, campus_id) VALUES ($1, $2, $3, 'Made Up Chooser', TRUE, FALSE, $4, $5, (SELECT id FROM campuses WHERE code = 'LN'))`, [sid, `${sid.toLowerCase()}@demo.invalid`, await bcrypt.hash("ChoosePass12345", 4), termId, mine]);
    await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, term_id, program_id, company, campus_id) VALUES ($1, $2, 'x', 'Made Up Placed', TRUE, $3, $4, $5, (SELECT id FROM campuses WHERE code = 'LN'))`, [otherId, `${otherId.toLowerCase()}@demo.invalid`, termId, mine, names.full]);
    const trainee = await login("student", `${sid.toLowerCase()}@demo.invalid`, "ChoosePass12345");
    const choices = () => jsonRequest(`/api/students/${sid}/company-choices`, { headers: authHeaders(trainee.token) });
    const choose = (company_ids) => jsonRequest(`/api/students/${sid}/company-choices`, jsonBody(trainee.token, "PUT", { company_ids }));
    const setWindow = (body, token = coordinatorToken) => jsonRequest(`/api/coordinator/terms/${termId}/choice-window`, jsonBody(token, "PUT", body));

    // No window: nothing to choose, and saving is refused.
    assert.equal((await choices()).body.window.state, "none");
    assert.equal((await choose([ids.any])).body.code, "WINDOW_CLOSED");

    // The programs a company takes: the coordinator only, and real programs only.
    const programs = (id, program_ids, token = coordinatorToken) => jsonRequest(`/api/coordinator/company-records/${id}/programs`, jsonBody(token, "PUT", { program_ids }));
    assert.equal((await programs(ids.open, [mine], supervisor.token)).response.status, 403);
    assert.equal((await programs(ids.open, [987654321])).response.status, 400);
    assert.equal((await programs(ids.open, [mine])).response.status, 200);
    assert.equal((await programs(ids.other, [theirs])).response.status, 200);

    // The window: the coordinator only; both times, close after open.
    const opens = new Date(Date.now() - 60 * 60_000).toISOString();
    const closes = new Date(Date.now() + 60 * 60_000).toISOString();
    assert.equal((await setWindow({ opens_at: opens, closes_at: closes }, supervisor.token)).response.status, 403);
    assert.equal((await setWindow({ opens_at: closes, closes_at: opens })).response.status, 400);
    assert.equal((await setWindow({ opens_at: opens })).response.status, 400);
    const set = await setWindow({ opens_at: opens, closes_at: closes });
    assert.equal(set.response.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.window.state, "open");

    // What may be chosen: approved, active, taking the program, with a free slot this term.
    const listed = await choices();
    assert.equal(listed.response.status, 200, JSON.stringify(listed.body));
    const offered = listed.body.options.map((option) => option.id);
    assert.ok(offered.includes(ids.open) && offered.includes(ids.any), JSON.stringify(offered));
    for (const refused of [ids.other, ids.applied, ids.full]) assert.equal(offered.includes(refused), false, `company ${refused} is not offered`);
    assert.equal(listed.body.options.find((option) => option.id === ids.open).free, 1);
    assert.equal((await jsonRequest(`/api/students/${sid}/company-choices`, { headers: authHeaders(studentToken) })).response.status, 403, "another student cannot read them");

    // Ranking: up to three, each once, only from what is offered.
    assert.equal((await choose([ids.any, ids.any])).response.status, 400);
    assert.equal((await choose([1, 2, 3, 4])).response.status, 400);
    for (const refused of [ids.other, ids.applied, ids.full]) assert.equal((await choose([refused])).body.code, "NOT_AVAILABLE");
    const saved = await choose([ids.open, ids.any]);
    assert.equal(saved.response.status, 200, JSON.stringify(saved.body));
    assert.deepEqual((await choices()).body.choices.map((choice) => [choice.rank, choice.company_id]), [[1, ids.open], [2, ids.any]]);
    assert.equal((await jsonRequest(`/api/students/${sid}/company-choices`, jsonBody(studentToken, "PUT", { company_ids: [ids.any] }))).response.status, 403, "nor choose for them");

    // The coordinator's view: demand against slots, and the student's ranks.
    const board = await jsonRequest(`/api/coordinator/company-choices?term_id=${termId}`, { headers: authHeaders(coordinatorToken) });
    assert.equal(board.response.status, 200, JSON.stringify(board.body));
    const open = board.body.companies.find((row) => row.id === ids.open);
    assert.deepEqual([open.first_choice, open.any_choice, open.slots, open.placed], [1, 1, 1, 0]);
    const row = board.body.students.find((student) => student.student_id === sid);
    assert.deepEqual(row.choices.map((choice) => choice.company_id), [ids.open, ids.any]);
    assert.ok(board.body.unassigned >= 1);
    assert.equal((await jsonRequest(`/api/coordinator/company-choices?term_id=${termId}`, { headers: authHeaders(supervisor.token) })).response.status, 403);

    // Assigning: a full company or one not approved is refused; a choice is set and the student is told.
    const assign = (company_id, token = coordinatorToken) => jsonRequest(`/api/coordinator/students/${sid}/assign-company`, jsonBody(token, "POST", { company_id }));
    assert.equal((await assign(ids.open, supervisor.token)).response.status, 403);
    assert.equal((await assign(ids.full)).body.code, "NO_SLOTS");
    assert.equal((await assign(ids.applied)).body.code, "COMPANY_NOT_APPROVED");
    const done = await assign(ids.open);
    assert.equal(done.response.status, 200, JSON.stringify(done.body));
    const placed = (await pool.query(`SELECT company, company_id FROM students WHERE student_id = $1`, [sid])).rows[0];
    assert.deepEqual([placed.company, placed.company_id], [names.open, ids.open]);
    assert.equal((await pool.query(`SELECT 1 FROM notifications WHERE student_id = $1 AND title = 'Your agency is assigned'`, [sid])).rows.length, 1);
    assert.equal((await choices()).body.assigned, names.open);
    // A choice already made stays listed once its company fills.
    assert.ok((await choices()).body.options.some((option) => option.id === ids.open));

    // A closed window keeps the choices but refuses changes.
    await pool.query(`UPDATE terms SET choice_opens_at = NOW() - INTERVAL '2 days', choice_closes_at = NOW() - INTERVAL '1 day' WHERE id = $1`, [termId]);
    assert.equal((await choose([ids.any])).body.code, "WINDOW_CLOSED");
    const closed = await choices();
    assert.equal(closed.body.window.state, "closed");
    assert.equal(closed.body.choices.length, 2);
    assert.equal((await setWindow({ opens_at: null, closes_at: null })).body.window.state, "none");

    // Audited.
    const logged = (await pool.query(`SELECT action FROM audit_log WHERE entity_id IN ($1, $2, $3) AND action IN ('company_choice.save', 'company.assign', 'term.choice_window', 'company.programs')`, [sid, String(termId), String(ids.open)])).rows.map((entry) => entry.action);
    for (const action of ["company_choice.save", "company.assign", "term.choice_window", "company.programs"]) assert.ok(logged.includes(action), `${action} is audited`);
  } finally {
    await pool.query(`DELETE FROM notifications WHERE student_id = ANY($1)`, [[sid, otherId]]);
    await pool.query(`DELETE FROM students WHERE student_id = ANY($1)`, [[sid, otherId]]);
    await pool.query(`DELETE FROM companies WHERE id = ANY($1)`, [Object.values(ids)]);
    await pool.query(`DELETE FROM terms WHERE id = $1`, [termId]);
    await pool.end();
  }
});

/*
| Phase 2.3: the monitoring plan
*/

test("the monitoring plan: weeks run Monday to Sunday in Philippine dates", () => {
  require("tsx/cjs");
  const { weekOf } = require("../src/services/monitoringPlan.ts");
  assert.deepEqual(weekOf("2026-11-25"), { start: "2026-11-23", end: "2026-11-29" });
  assert.deepEqual(weekOf("2026-11-29"), { start: "2026-11-23", end: "2026-11-29" });
  assert.deepEqual(weekOf("2026-11-30"), { start: "2026-11-30", end: "2026-12-06" });
});

test("the monitoring plan: planning, overdue and this week, the reminder, moving, marking done", async (t) => {
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { remindPlannedCheckIns } = require("../src/services/monitoringPlan.ts");
  const { phToday } = require("../src/services/phTime.ts");
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const sid = `MON-${stamp}`.toUpperCase();
  const companyName = `Made Up Monitored Office ${stamp}`;
  const today = phToday();
  const day = (offset) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
  const companyId = (await pool.query(`INSERT INTO companies (name, status, slots) VALUES ($1, 'approved', 5) RETURNING id`, [companyName])).rows[0].id;
  await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, company, campus_id) VALUES ($1, $2, 'x', 'Made Up Monitored', TRUE, $3, (SELECT id FROM campuses WHERE code = 'LN'))`, [sid, `${sid.toLowerCase()}@demo.invalid`, companyName]);
  const supervisor = await supervisorSession();
  const plan = (body, token = coordinatorToken) => jsonRequest("/api/coordinator/monitoring-plan", jsonBody(token, "POST", { company_id: companyId, ...body }));
  try {
    // Checked: who, what kind, when, and that the student is placed there.
    assert.equal((await plan({ kind: "call", planned_on: day(1) }, supervisor.token)).response.status, 403);
    assert.equal((await plan({ kind: "lunch", planned_on: day(1) })).response.status, 400);
    assert.match((await plan({ kind: "call", planned_on: day(-1) })).body.message, /today or later/);
    assert.equal((await plan({ kind: "call", planned_on: day(1), student_id: "NOT-PLACED-HERE" })).response.status, 400);

    const tomorrow = await plan({ kind: "visit", planned_on: day(1), note: "See the new desk area." });
    assert.equal(tomorrow.response.status, 201, JSON.stringify(tomorrow.body));
    const aboutStudent = await plan({ kind: "message", planned_on: today, student_id: sid });
    assert.equal(aboutStudent.response.status, 201, JSON.stringify(aboutStudent.body));
    assert.equal(aboutStudent.body.plan.student, "Made Up Monitored");
    const later = await plan({ kind: "call", planned_on: day(30) });
    // One already late (planned before today, as if made then).
    const late = (await pool.query(
      `INSERT INTO site_visits (company_id, kind, status, planned_on, visited_by, visited_by_name) VALUES ($1, 'call', 'planned', $2, 'test', 'Test') RETURNING id`,
      [companyId, day(-2)]
    )).rows[0].id;

    const board = await jsonRequest("/api/coordinator/monitoring-plan", { headers: authHeaders(coordinatorToken) });
    assert.equal(board.response.status, 200, JSON.stringify(board.body));
    const ids = (list) => list.map((row) => row.id);
    assert.ok(ids(board.body.overdue).includes(late));
    assert.ok(ids(board.body.this_week).includes(aboutStudent.body.plan.id));
    assert.ok(ids(board.body.later).includes(later.body.plan.id));
    assert.ok(board.body.companies.find((row) => row.id === companyId).students.some((row) => row.student_id === sid));
    // The visit log shows only visits made.
    const log = await jsonRequest(`/api/coordinator/site-visits?company_id=${companyId}`, { headers: authHeaders(coordinatorToken) });
    assert.deepEqual(log.body.visits, []);

    // The reminder: the day before, once.
    const sent = [];
    const writer = async (note) => sent.push(note);
    assert.ok((await remindPlannedCheckIns(pool, writer, today)) >= 1);
    const mine = sent.find((note) => note.message.includes(companyName));
    assert.ok(mine, "the planner is reminded");
    assert.equal(mine.title, "Check-in tomorrow");
    assert.ok(mine.coordinatorId);
    sent.length = 0;
    await remindPlannedCheckIns(pool, writer, today);
    assert.equal(sent.some((note) => note.message.includes(companyName)), false, "only once");

    // Moving it to another day asks for a new reminder.
    const id = tomorrow.body.plan.id;
    const moved = await jsonRequest(`/api/coordinator/monitoring-plan/${id}`, jsonBody(coordinatorToken, "PUT", { kind: "call", planned_on: day(2) }));
    assert.equal(moved.response.status, 200, JSON.stringify(moved.body));
    assert.equal((await pool.query(`SELECT reminded_at FROM site_visits WHERE id = $1`, [id])).rows[0].reminded_at, null);

    // Marking done: findings, a day that has come; then it is in the log and no longer planned.
    const done = (body) => jsonRequest(`/api/coordinator/monitoring-plan/${id}/done`, jsonBody(coordinatorToken, "POST", body));
    assert.equal((await done({ findings: "short" })).response.status, 400);
    assert.equal((await done({ findings: "All fine at the desk area.", done_on: day(3) })).response.status, 400);
    const marked = await done({ findings: "All fine at the desk area.", follow_up: "Call next month." });
    assert.equal(marked.response.status, 200, JSON.stringify(marked.body));
    assert.equal((await done({ findings: "All fine at the desk area." })).response.status, 404, "only once");
    const logged = await jsonRequest(`/api/coordinator/site-visits?company_id=${companyId}`, { headers: authHeaders(coordinatorToken) });
    assert.deepEqual(logged.body.visits.map((row) => row.id), [id]);
    assert.equal((await jsonRequest(`/api/coordinator/monitoring-plan/${id}`, jsonBody(coordinatorToken, "PUT", { kind: "call", planned_on: day(2) }))).response.status, 404);
    // A done row is not edited as a plan, and a plan is not edited as a visit.
    assert.equal((await jsonRequest(`/api/coordinator/site-visits/${late}`, jsonBody(coordinatorToken, "PUT", { company_id: companyId, visit_date: today, findings: "Edited as a visit." }))).response.status, 404);

    // A planned one is removed like a visit.
    assert.equal((await jsonRequest(`/api/coordinator/site-visits/${later.body.plan.id}`, { method: "DELETE", headers: authHeaders(coordinatorToken) })).response.status, 200);

    const actions = (await pool.query(`SELECT action FROM audit_log WHERE action LIKE 'check_in.%' AND created_at > NOW() - INTERVAL '10 minutes'`)).rows.map((row) => row.action);
    for (const action of ["check_in.plan", "check_in.change", "check_in.done"]) assert.ok(actions.includes(action), `${action} is audited`);
  } finally {
    await pool.query(`DELETE FROM site_visits WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM companies WHERE id = $1`, [companyId]);
    await pool.end();
  }
});

/*
| Phase 2.4: hard copies received, and their transmittal
*/

test("hard copies: recorded for a document and a final evaluation, with a scan, shown, and taken off", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const sid = `HCP-${stamp}`.toUpperCase();
  const other = `HCQ-${stamp}`.toUpperCase();
  await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, campus_id) VALUES ($1, $2, 'x', 'Made Up Paper Trainee', TRUE, (SELECT id FROM campuses WHERE code = 'LN')), ($3, $4, 'x', 'Made Up Other', TRUE, (SELECT id FROM campuses WHERE code = 'LN'))`, [sid, `${sid.toLowerCase()}@demo.invalid`, other, `${other.toLowerCase()}@demo.invalid`]);
  const doc = (await pool.query(`INSERT INTO documents (student_id, doc_type, original_filename, file_path, mime_type, size_bytes, status) VALUES ($1::text, 'Made Up Letter', 'letter.pdf', $1::text || '-made-up.pdf', 'application/pdf', 10, 'Approved') RETURNING id`, [sid])).rows[0].id;
  const otherDoc = (await pool.query(`INSERT INTO documents (student_id, doc_type, original_filename, file_path, mime_type, size_bytes, status) VALUES ($1::text, 'Made Up Letter', 'letter.pdf', $1::text || '-made-up.pdf', 'application/pdf', 10, 'Approved') RETURNING id`, [other])).rows[0].id;
  const evaluation = (await pool.query(`INSERT INTO final_evaluations (student_id, form_id, form_snapshot, supervisor_id, supervisor_name, ratings, average, remarks) VALUES ($1, 1, '{}'::jsonb, 'SUP', 'Made Up Supervisor', '{}'::jsonb, 4.5, 'Made up remarks.') RETURNING id`, [sid])).rows[0].id;
  const supervisor = await supervisorSession();
  const base = `/api/coordinator/students/${sid}/hard-copies`;
  const record = (type, id, fields, token = coordinatorToken, file) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    if (file) form.append("scan", file.blob, file.name);
    return jsonRequest(`/api/coordinator/students/${sid}/hard-copies/${type}/${id}`, { method: "PUT", headers: authHeaders(token), body: form });
  };
  try {
    const fields = { received_on: "2026-11-20", received_by_name: "Made Up Office Clerk", note: "Two copies." };
    assert.equal((await record("document", doc, fields, supervisor.token)).response.status, 403);
    assert.equal((await record("memo", doc, fields)).response.status, 404);
    assert.equal((await record("document", otherDoc, fields)).response.status, 404, "another student's document is not reached through this one");
    assert.equal((await record("document", doc, { ...fields, received_on: "2999-01-01" })).response.status, 400);
    assert.equal((await record("document", doc, { ...fields, received_by_name: "" })).response.status, 400);
    const wrongType = await record("document", doc, fields, coordinatorToken, { blob: new Blob(["x"], { type: "text/plain" }), name: "scan.txt" });
    assert.equal(wrongType.response.status, 400);

    const pdf = new Blob(["%PDF-1.4 made up transmittal"], { type: "application/pdf" });
    const saved = await record("document", doc, fields, coordinatorToken, { blob: pdf, name: "transmittal.pdf" });
    assert.equal(saved.response.status, 200, JSON.stringify(saved.body));
    assert.equal((await record("final_evaluation", evaluation, { received_on: "2026-11-21", received_by_name: "Made Up Office Clerk" })).response.status, 200);

    const listed = await jsonRequest(base, { headers: authHeaders(coordinatorToken) });
    assert.equal(listed.response.status, 200, JSON.stringify(listed.body));
    assert.equal(listed.body.student.name, "Made Up Paper Trainee");
    const item = (type, id) => listed.body.items.find((row) => row.record_type === type && row.record_id === id);
    assert.deepEqual(item("document", doc).hard_copy, { received_on: "2026-11-20", received_by_name: "Made Up Office Clerk", note: "Two copies.", has_scan: true });
    assert.equal(item("final_evaluation", evaluation).hard_copy.has_scan, false);
    assert.equal((await jsonRequest(base, { headers: authHeaders(supervisor.token) })).response.status, 403);

    // The documents list says so too.
    const documents = await jsonRequest(`/api/coordinator/documents?q=${encodeURIComponent(sid)}`, { headers: authHeaders(coordinatorToken) });
    const row = documents.body.documents.find((entry) => entry.id === doc);
    assert.equal(row?.hard_copy_received_on, "2026-11-20", JSON.stringify(row));

    // The scan opens for a coordinator; changing the record without a new scan keeps it.
    const scan = await fetch(new URL(`/api/coordinator/students/${sid}/hard-copies/document/${doc}/scan`, apiBaseUrl), { headers: authHeaders(coordinatorToken) });
    assert.equal(scan.status, 200);
    assert.match(await scan.text(), /made up transmittal/);
    assert.equal((await record("document", doc, { ...fields, note: "" })).response.status, 200);
    assert.equal((await fetch(new URL(`/api/coordinator/students/${sid}/hard-copies/document/${doc}/scan`, apiBaseUrl), { headers: authHeaders(coordinatorToken) })).status, 200);

    // Taken off: the scan goes with it.
    const removed = await jsonRequest(`/api/coordinator/students/${sid}/hard-copies/document/${doc}`, { method: "DELETE", headers: authHeaders(coordinatorToken) });
    assert.equal(removed.response.status, 200, JSON.stringify(removed.body));
    assert.equal((await jsonRequest(`/api/coordinator/students/${sid}/hard-copies/document/${doc}`, { method: "DELETE", headers: authHeaders(coordinatorToken) })).response.status, 404);
    assert.equal((await fetch(new URL(`/api/coordinator/students/${sid}/hard-copies/document/${doc}/scan`, apiBaseUrl), { headers: authHeaders(coordinatorToken) })).status, 404);

    const actions = (await pool.query(`SELECT action FROM audit_log WHERE entity_id = $1 AND action LIKE 'hard_copy.%'`, [sid])).rows.map((entry) => entry.action);
    for (const action of ["hard_copy.record", "hard_copy.remove", "hard_copy.scan_view"]) assert.ok(actions.includes(action), `${action} is audited`);
  } finally {
    await pool.query(`DELETE FROM hard_copies WHERE student_id = ANY($1)`, [[sid, other]]);
    await pool.query(`DELETE FROM final_evaluations WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM documents WHERE student_id = ANY($1)`, [[sid, other]]);
    await pool.query(`DELETE FROM students WHERE student_id = ANY($1)`, [[sid, other]]);
    await pool.end();
  }
});

/*
| Phase 2.5: the coordinator approves or returns a completion request
*/

test("completion: approved once, or returned with a note so the student can ask again", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const bcrypt = require("bcryptjs");
  const stamp = Date.now().toString(36);
  const sid = `CMP-${stamp}`.toUpperCase();
  const email = `${sid.toLowerCase()}@demo.invalid`;
  await pool.query(
    `INSERT INTO students (student_id, email, password, name, is_active, must_change_password, completion_requested_at, campus_id) VALUES ($1, $2, $3, 'Made Up Finisher', TRUE, FALSE, NULL, (SELECT id FROM campuses WHERE code = 'LN'))`,
    [sid, email, await bcrypt.hash("FinishPass12345", 4)]
  );
  const supervisor = await supervisorSession();
  const approve = (token = coordinatorToken) => jsonRequest(`/api/coordinator/students/${sid}/completion/approve`, jsonBody(token, "POST", {}));
  const giveBack = (note, token = coordinatorToken) => jsonRequest(`/api/coordinator/students/${sid}/completion/return`, jsonBody(token, "POST", { note }));
  try {
    // Nothing asked yet: nothing to decide.
    assert.equal((await approve()).response.status, 409);
    assert.equal((await giveBack("Fix the attendance logs first.")).response.status, 409);
    assert.equal((await jsonRequest(`/api/coordinator/students/NOBODY-${stamp}/completion/approve`, jsonBody(coordinatorToken, "POST", {}))).response.status, 404);

    await pool.query(`UPDATE students SET completion_requested_at = NOW() WHERE student_id = $1`, [sid]);
    assert.equal((await approve(supervisor.token)).response.status, 403);
    assert.equal((await giveBack("short")).response.status, 400);

    // Returned: the request is cleared, the note kept, and the student told.
    const returned = await giveBack("Upload the signed endorsement letter again.");
    assert.equal(returned.response.status, 200, JSON.stringify(returned.body));
    const trainee = await login("student", email, "FinishPass12345");
    const after = await jsonRequest(`/api/students/${sid}/completion`, { headers: authHeaders(trainee.token) });
    assert.equal(after.body.requested_at, null);
    assert.equal(after.body.return_note, "Upload the signed endorsement letter again.");
    assert.ok(after.body.returned_at);
    assert.equal((await pool.query(`SELECT 1 FROM notifications WHERE student_id = $1 AND title = 'Your completion review was returned'`, [sid])).rows.length, 1);

    // Asked again, then approved once.
    await pool.query(`UPDATE students SET completion_requested_at = NOW() WHERE student_id = $1`, [sid]);
    const approved = await approve();
    assert.equal(approved.response.status, 200, JSON.stringify(approved.body));
    assert.equal((await approve()).response.status, 409, "only once");
    const done = await jsonRequest(`/api/students/${sid}/completion`, { headers: authHeaders(trainee.token) });
    assert.ok(done.body.approved_at);
    assert.ok(done.body.approved_by);
    assert.equal(done.body.return_note, null, "an approval clears the old note");
    assert.equal((await pool.query(`SELECT 1 FROM notifications WHERE student_id = $1 AND title = 'Your OJT completion is approved'`, [sid])).rows.length, 1);
    const record = await jsonRequest(`/api/coordinator/students/${sid}/overview`, { headers: authHeaders(coordinatorToken) });
    assert.ok(record.body.student.completion_approved_at, JSON.stringify(Object.keys(record.body)));

    // An approval can still be returned, which takes it back.
    assert.equal((await giveBack("The final evaluation was entered for the wrong term.")).response.status, 200);
    assert.equal((await pool.query(`SELECT completion_approved_at FROM students WHERE student_id = $1`, [sid])).rows[0].completion_approved_at, null);

    const actions = (await pool.query(`SELECT action FROM audit_log WHERE entity_id = $1 AND action LIKE 'completion.%'`, [sid])).rows.map((row) => row.action);
    for (const action of ["completion.approve", "completion.return"]) assert.ok(actions.includes(action), `${action} is audited`);
  } finally {
    await pool.query(`DELETE FROM notifications WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.end();
  }
});

/*
| Phase 2.6: semesters, and programs whose OJT spans two terms
*/

test("semesters: a term's semester and year, a program's OJT semesters, the warning, and carrying over with the hours", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const supervisor = await supervisorSession();
  const college = (await pool.query(`SELECT id FROM colleges ORDER BY id LIMIT 1`)).rows[0].id;
  const program = (code, name) => pool.query(`INSERT INTO programs (college_id, name, short_code) VALUES ($1, $2, $3) RETURNING id`, [college, name, code]).then((r) => r.rows[0].id);
  const twoTerm = await program(`TT${stamp}`.slice(0, 12), `Made Up Two Term ${stamp}`);
  const secondOnly = await program(`SO${stamp}`.slice(0, 12), `Made Up Second Only ${stamp}`);
  const ids = { a: `SEA-${stamp}`.toUpperCase(), b: `SEB-${stamp}`.toUpperCase() };
  const terms = [];
  const makeTerm = async (body) => {
    const made = await jsonRequest("/api/coordinator/terms", jsonBody(coordinatorToken, "POST", body));
    if (made.response.status === 201) terms.push(made.body.term.id);
    return made;
  };
  try {
    // The term's semester and academic year: checked, kept, and left alone by an edit that does not send them.
    assert.equal((await makeTerm({ name: `Bad sem ${stamp}`, start_date: "2099-08-01", end_date: "2099-12-15", semester: "third" })).response.status, 400);
    assert.equal((await makeTerm({ name: `Bad year ${stamp}`, start_date: "2099-08-01", end_date: "2099-12-15", academic_year: "2099-2101" })).response.status, 400);
    const first = await makeTerm({ name: `First ${stamp}`, start_date: "2099-08-01", end_date: "2099-12-15", semester: "first", academic_year: "2099-2100" });
    assert.equal(first.response.status, 201, JSON.stringify(first.body));
    assert.deepEqual([first.body.term.semester, first.body.term.academic_year], ["first", "2099-2100"]);
    const second = await makeTerm({ name: `Second ${stamp}`, start_date: "2100-01-10", end_date: "2100-05-20", semester: "second", academic_year: "2099-2100" });
    const firstId = first.body.term.id;
    const edited = await jsonRequest(`/api/coordinator/terms/${firstId}`, jsonBody(coordinatorToken, "PUT", { name: `First ${stamp}`, start_date: "2099-08-02", end_date: "2099-12-15" }));
    assert.equal(edited.response.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.term.semester, "first", "an edit without the fields keeps them");

    // A program's OJT semesters: checked, in order.
    const setSemesters = (id, semesters, token = coordinatorToken) => jsonRequest(`/api/coordinator/programs/${id}/ojt-semesters`, jsonBody(token, "PUT", { semesters }));
    assert.equal((await setSemesters(twoTerm, ["first"], supervisor.token)).response.status, 403);
    assert.equal((await setSemesters(twoTerm, ["first", "first"])).response.status, 400);
    assert.equal((await setSemesters(twoTerm, ["first", "second", "midyear"])).response.status, 400);
    assert.equal((await setSemesters(twoTerm, ["first", "second"])).response.status, 200);
    assert.equal((await setSemesters(secondOnly, ["second"])).response.status, 200);
    const listed = await jsonRequest("/api/coordinator/program-semesters", { headers: authHeaders(coordinatorToken) });
    assert.deepEqual(listed.body.semesters[twoTerm], ["first", "second"]);

    // Two students in the first-semester term: one continues, one is in the wrong semester.
    await pool.query(
      `INSERT INTO students (student_id, email, password, name, is_active, program_id, term_id, campus_id) VALUES
         ($1, $2, 'x', 'Made Up Continuer', TRUE, $3, $5, (SELECT id FROM campuses WHERE code = 'LN')), ($4, $6, 'x', 'Made Up Misplaced', TRUE, $7, $5, (SELECT id FROM campuses WHERE code = 'LN'))`,
      [ids.a, `${ids.a.toLowerCase()}@demo.invalid`, twoTerm, ids.b, firstId, `${ids.b.toLowerCase()}@demo.invalid`, secondOnly]
    );
    await pool.query(`INSERT INTO attendance (student_id, date, time_in, time_out, hours, status) VALUES ($1, '2099-09-01', '2099-09-01 08:00', '2099-09-01 17:00', 8, 'Verified')`, [ids.a]);
    const check = await jsonRequest(`/api/coordinator/terms/${firstId}/semester-check`, { headers: authHeaders(coordinatorToken) });
    assert.equal(check.response.status, 200, JSON.stringify(check.body));
    assert.deepEqual(check.body.elsewhere.map((row) => row.student_id), [ids.b]);
    assert.deepEqual(check.body.elsewhere[0].program_semesters, ["second"]);
    assert.deepEqual(check.body.continuing.map((row) => [row.student_id, row.next_semester]), [[ids.a, "second"]]);

    // Carrying over: the continuing student moves, with their hours; the other stays.
    const carry = (body, token = coordinatorToken) => jsonRequest(`/api/coordinator/terms/${firstId}/carry-over`, jsonBody(token, "POST", body));
    assert.equal((await carry({ to_term_id: second.body.term.id }, supervisor.token)).response.status, 403);
    assert.equal((await carry({ to_term_id: firstId })).response.status, 400);
    const moved = await carry({ to_term_id: second.body.term.id });
    assert.equal(moved.response.status, 200, JSON.stringify(moved.body));
    assert.deepEqual(moved.body.moved, [ids.a]);
    const after = (await pool.query(`SELECT student_id, term_id FROM students WHERE student_id = ANY($1) ORDER BY student_id`, [[ids.a, ids.b]])).rows;
    assert.deepEqual(after.map((row) => Number(row.term_id)), [second.body.term.id, firstId]);
    const hours = (await pool.query(`SELECT COALESCE(SUM(hours), 0)::float AS h FROM attendance WHERE student_id = $1 AND status = 'Verified'`, [ids.a])).rows[0].h;
    assert.equal(hours, 8, "the hours come with them");

    const actions = (await pool.query(`SELECT action FROM audit_log WHERE action IN ('program.ojt_semesters', 'term.carry_over') AND created_at > NOW() - INTERVAL '10 minutes'`)).rows.map((row) => row.action);
    for (const action of ["program.ojt_semesters", "term.carry_over"]) assert.ok(actions.includes(action), `${action} is audited`);
  } finally {
    await pool.query(`DELETE FROM attendance WHERE student_id = ANY($1)`, [Object.values(ids)]);
    await pool.query(`DELETE FROM students WHERE student_id = ANY($1)`, [Object.values(ids)]);
    await pool.query(`DELETE FROM programs WHERE id = ANY($1)`, [[twoTerm, secondOnly]]);
    await pool.query(`DELETE FROM terms WHERE id = ANY($1)`, [terms]);
    await pool.end();
  }
});

/*
| Phase 2.7: why a time-in came without a photo
*/

test("a time-in without a photo keeps why: no connection, a camera problem, or a check that took too long", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const bcrypt = require("bcryptjs");
  const stamp = Date.now().toString(36);
  const made = [];
  const trainee = async (suffix) => {
    const sid = `NPH-${suffix}-${stamp}`.toUpperCase();
    made.push(sid);
    await pool.query(
      `INSERT INTO students (student_id, email, password, name, is_active, must_change_password, campus_id) VALUES ($1, $2, $3, 'Made Up No Photo', TRUE, FALSE, (SELECT id FROM campuses WHERE code = 'LN'))`,
      [sid, `${sid.toLowerCase()}@demo.invalid`, await bcrypt.hash("NoPhotoPass123", 4)]
    );
    const session = await login("student", `${sid.toLowerCase()}@demo.invalid`, "NoPhotoPass123");
    return { sid, token: session.token };
  };
  const send = (token, extra) =>
    jsonRequest("/api/attendance/offline-time-in", jsonBody(token, "POST", {
      occurred_at: new Date(Date.now() - 5 * 60_000).toISOString(),
      client_request_id: `nph-${Math.random().toString(36).slice(2)}`,
      ...extra,
    }));
  try {
    for (const [suffix, extra, expected] of [
      ["A", { no_photo_reason: "camera_problem" }, "camera_problem"],
      ["B", { no_photo_reason: "check_too_long" }, "check_too_long"],
      ["C", {}, "no_connection"],
      ["D", { no_photo_reason: "face_recognition_off" }, "no_connection"],
    ]) {
      const { sid, token } = await trainee(suffix);
      const sent = await send(token, extra);
      assert.equal(sent.response.status, 201, JSON.stringify(sent.body));
      assert.equal(sent.body.attendance.no_photo_reason, expected);
      const kept = (await pool.query(`SELECT no_photo_reason, image_url, status FROM attendance WHERE student_id = $1`, [sid])).rows[0];
      assert.deepEqual([kept.no_photo_reason, kept.image_url, kept.status], [expected, null, "Pending"]);
    }
  } finally {
    await pool.query(`DELETE FROM attendance WHERE student_id = ANY($1)`, [made]);
    await pool.query(`DELETE FROM notifications WHERE student_id = ANY($1)`, [made]);
    await pool.query(`DELETE FROM students WHERE student_id = ANY($1)`, [made]);
    await pool.end();
  }
});

/*
| Phase 2 review fixes
*/

test("phase 2 review: clearing a location needs no radius, and a failed check-in reminder is tried again", async (t) => {
  require("tsx/cjs");
  const geo = require("../src/services/geofence.ts");
  assert.deepEqual(geo.readFence({ latitude: null, longitude: null, radius_m: 0 }), { latitude: null, longitude: null, radius_m: 200 });
  assert.match(geo.readFence({ latitude: 16, longitude: 120, radius_m: 0 }).problem, /20 to 5000/);

  if (needsWrites(t)) return;
  const { remindPlannedCheckIns } = require("../src/services/monitoringPlan.ts");
  const { phToday } = require("../src/services/phTime.ts");
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const companyId = (await pool.query(`INSERT INTO companies (name, status) VALUES ($1, 'approved') RETURNING id`, [`Made Up Retry ${stamp}`])).rows[0].id;
  try {
    const id = (await pool.query(
      `INSERT INTO site_visits (company_id, kind, status, planned_on, visited_by, visited_by_name) VALUES ($1, 'call', 'planned', $2::date + 1, 'test', 'Test') RETURNING id`,
      [companyId, phToday()]
    )).rows[0].id;
    await remindPlannedCheckIns(pool, async () => { throw new Error("made up failure"); });
    assert.equal((await pool.query(`SELECT reminded_at FROM site_visits WHERE id = $1`, [id])).rows[0].reminded_at, null, "claimed back after a failure");
    const sent = [];
    await remindPlannedCheckIns(pool, async (note) => sent.push(note));
    assert.ok(sent.some((note) => note.message.includes(`Made Up Retry ${stamp}`)), "sent on the next round");
  } finally {
    await pool.query(`DELETE FROM site_visits WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM companies WHERE id = $1`, [companyId]);
    await pool.end();
  }
});

test("phase 2 review: carrying over refuses to overfill a company and leaves the old block; assigning drops another company's supervisor", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const college = (await pool.query(`SELECT id FROM colleges ORDER BY id LIMIT 1`)).rows[0].id;
  const programId = (await pool.query(`INSERT INTO programs (college_id, name, short_code) VALUES ($1, $2, $3) RETURNING id`, [college, `Made Up Review ${stamp}`, `RV${stamp}`.slice(0, 12)])).rows[0].id;
  await pool.query(`INSERT INTO program_terms (program_id, part, semester) VALUES ($1, 1, 'first'), ($1, 2, 'second')`, [programId]);
  const term = async (name, semester) => (await pool.query(`INSERT INTO terms (name, start_date, end_date, semester) VALUES ($1, '2097-08-01', '2097-12-01', $2) RETURNING id`, [name, semester])).rows[0].id;
  const first = await term(`Review first ${stamp}`, "first");
  const second = await term(`Review second ${stamp}`, "second");
  const companyName = `Made Up One Slot ${stamp}`;
  const companyId = (await pool.query(`INSERT INTO companies (name, status, slots) VALUES ($1, 'approved', 1) RETURNING id`, [companyName])).rows[0].id;
  const otherCompanyId = (await pool.query(`INSERT INTO companies (name, status) VALUES ($1, 'approved') RETURNING id`, [`Made Up Other ${stamp}`])).rows[0].id;
  const blockId = (await pool.query(`INSERT INTO blocks (program_id, year_level, section, term_id) VALUES ($1, 4, 'A', $2) RETURNING id`, [programId, first])).rows[0].id;
  const ids = [`RVA-${stamp}`, `RVB-${stamp}`].map((id) => id.toUpperCase());
  const supervisorId = (await pool.query(`SELECT supervisor_id FROM supervisors WHERE is_active = TRUE AND company_id IS NOT NULL ORDER BY supervisor_id LIMIT 1`)).rows[0]?.supervisor_id;
  try {
    await pool.query(
      `INSERT INTO students (student_id, email, password, name, is_active, program_id, term_id, block_id, company, campus_id) VALUES
         ($1, $2, 'x', 'Made Up Mover', TRUE, $5, $6, $7, $8, (SELECT id FROM campuses WHERE code = 'LN')), ($3, $4, 'x', 'Made Up Already There', TRUE, $5, $9, NULL, $8, (SELECT id FROM campuses WHERE code = 'LN'))`,
      [ids[0], `${ids[0].toLowerCase()}@demo.invalid`, ids[1], `${ids[1].toLowerCase()}@demo.invalid`, programId, first, blockId, companyName, second]
    );
    const carry = () => jsonRequest(`/api/coordinator/terms/${first}/carry-over`, jsonBody(coordinatorToken, "POST", { to_term_id: second }));
    const full = await carry();
    assert.equal(full.response.status, 409, JSON.stringify(full.body));
    assert.match(full.body.message, /would have 2 students for 1 slots/);
    assert.equal(Number((await pool.query(`SELECT term_id FROM students WHERE student_id = $1`, [ids[0]])).rows[0].term_id), first, "nobody moved");

    await pool.query(`UPDATE companies SET slots = 2 WHERE id = $1`, [companyId]);
    const moved = await carry();
    assert.equal(moved.response.status, 200, JSON.stringify(moved.body));
    const row = (await pool.query(`SELECT term_id, block_id FROM students WHERE student_id = $1`, [ids[0]])).rows[0];
    assert.deepEqual([Number(row.term_id), row.block_id], [second, null]);

    // Assigning to another company drops a supervisor of a different company.
    if (supervisorId) {
      await pool.query(`UPDATE students SET supervisor_id = $2 WHERE student_id = $1`, [ids[1], supervisorId]);
      const assigned = await jsonRequest(`/api/coordinator/students/${ids[1]}/assign-company`, jsonBody(coordinatorToken, "POST", { company_id: otherCompanyId }));
      assert.equal(assigned.response.status, 200, JSON.stringify(assigned.body));
      assert.equal((await pool.query(`SELECT supervisor_id FROM students WHERE student_id = $1`, [ids[1]])).rows[0].supervisor_id, null);
    }
  } finally {
    await pool.query(`DELETE FROM notifications WHERE student_id = ANY($1)`, [ids]);
    await pool.query(`DELETE FROM students WHERE student_id = ANY($1)`, [ids]);
    await pool.query(`DELETE FROM blocks WHERE id = $1`, [blockId]);
    await pool.query(`DELETE FROM companies WHERE id = ANY($1)`, [[companyId, otherCompanyId]]);
    await pool.query(`DELETE FROM terms WHERE id = ANY($1)`, [[first, second]]);
    await pool.query(`DELETE FROM programs WHERE id = $1`, [programId]);
    await pool.end();
  }
});

test("phase 2 review: the visit log shows a visit about one student only within the coordinator's scope", async (t) => {
  if (needsWrites(t)) return;
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const coordinatorId = `VSC-${stamp}`.toUpperCase();
  const inside = `VSI-${stamp}`.toUpperCase();
  const outside = `VSO-${stamp}`.toUpperCase();
  const bsit = (await pool.query(`SELECT id FROM programs WHERE short_code = 'BSIT'`)).rows[0].id;
  const bpa = (await pool.query(`SELECT id FROM programs WHERE short_code = 'BPA'`)).rows[0].id;
  const companyId = (await pool.query(`INSERT INTO companies (name, status) VALUES ($1, 'approved') RETURNING id`, [`Made Up Scoped Visits ${stamp}`])).rows[0].id;
  await pool.query(`INSERT INTO coordinators (coordinator_id, email, password, name, must_change_password) VALUES ($1, $2, $3, 'Made Up Scoped', FALSE)`, [coordinatorId, `${coordinatorId.toLowerCase()}@demo.invalid`, await bcrypt.hash("ScopedVisits123", 4)]);
  await pool.query(`INSERT INTO coordinator_scopes (coordinator_id, program_id) VALUES ($1, $2)`, [coordinatorId, bsit]);
  // Plan B Task 2: the scope is a role grant, written by whoever sets it (here: the test).
  await pool.query(`INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by) VALUES ('faculty', $1, 'coordinator', 'program', $2, 'api.test')`, [coordinatorId, bsit]);
  for (const [sid, program] of [[inside, bsit], [outside, bpa]]) {
    await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, program_id, campus_id) VALUES ($1, $2, 'x', 'Made Up Visited', TRUE, $3, (SELECT id FROM campuses WHERE code = 'LN'))`, [sid, `${sid.toLowerCase()}@demo.invalid`, program]);
  }
  const visit = async (studentId, findings) =>
    (await pool.query(
      `INSERT INTO site_visits (company_id, student_id, visit_date, visited_by, visited_by_name, findings) VALUES ($1, $2, CURRENT_DATE, 'test', 'Test', $3) RETURNING id`,
      [companyId, studentId, findings]
    )).rows[0].id;
  try {
    const ids = { company: await visit(null, "About the whole company."), inside: await visit(inside, "About the student inside."), outside: await visit(outside, "About the student outside.") };
    const token = (await jsonRequest("/api/login/coordinator", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: `${coordinatorId.toLowerCase()}@demo.invalid`, password: "ScopedVisits123" }) })).body.token;
    const seen = (await jsonRequest(`/api/coordinator/site-visits?company_id=${companyId}`, { headers: authHeaders(token) })).body.visits.map((row) => row.id);
    assert.ok(seen.includes(ids.company) && seen.includes(ids.inside), JSON.stringify(seen));
    assert.equal(seen.includes(ids.outside), false, "a visit about a student outside the scope is not shown");
    const all = (await jsonRequest(`/api/coordinator/site-visits?company_id=${companyId}`, { headers: authHeaders(coordinatorToken) })).body.visits.map((row) => row.id);
    assert.equal(all.length, 3, "an unscoped coordinator sees all three");
  } finally {
    await pool.query(`DELETE FROM site_visits WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM coordinator_scopes WHERE coordinator_id = $1`, [coordinatorId]);
    await pool.query(`DELETE FROM coordinators WHERE coordinator_id = $1`, [coordinatorId]);
    await pool.query(`DELETE FROM students WHERE student_id = ANY($1)`, [[inside, outside]]);
    await pool.query(`DELETE FROM companies WHERE id = $1`, [companyId]);
    await pool.end();
  }
});
