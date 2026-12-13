/*
| API tests: the office and the administrator, agencies, and later fixes.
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
const { jsonBody, localTestPool, needsWrites, runBackendScript, supervisorSession, sweepRoutes, sweepStatus, signedIn } = require("./apiShared.cjs");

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
      // The sign-in just above counts an attempt and clears it after its answer has gone out,
      // so the row may still be there: overwrite it rather than collide with it.
      `INSERT INTO login_attempts (key_hash, window_start, failures, locked_until) VALUES ($1, NOW(), 9, NOW() + INTERVAL '15 minutes')
       ON CONFLICT (key_hash) DO UPDATE SET window_start = EXCLUDED.window_start, failures = EXCLUDED.failures, locked_until = EXCLUDED.locked_until`,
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

    // A renewed MOA (audit Y-3): the one it replaces is kept with its notarization, still opens,
    // and the new one starts un-notarized.
    const history = () => jsonRequest(`/api/coordinator/company-records/${company.id}/moa/history`, { headers: authHeaders(coordinatorToken) });
    assert.deepEqual((await history()).body.versions, []);
    const renewal = new FormData();
    renewal.set("file", new Blob([sampleFiles.png], { type: "image/png" }), "moa-2027.png");
    const renewed = await fetch(new URL(`/api/coordinator/company-records/${company.id}/moa`, apiBaseUrl), { method: "POST", headers: authHeaders(coordinatorToken), body: renewal });
    assert.equal(renewed.status, 201, await renewed.clone().text());
    assert.equal((await renewed.json()).archived_previous, true);
    const versions = (await history()).body.versions;
    assert.equal(versions.length, 1);
    assert.deepEqual([versions[0].file_name, versions[0].notarized, versions[0].notarized_on], ["moa.pdf", true, "2026-11-18"]);
    const earlier = await fetch(new URL(`/api/coordinator/company-records/${company.id}/moa/history/${versions[0].id}`, apiBaseUrl), { headers: authHeaders(coordinatorToken) });
    assert.equal(earlier.status, 200);
    assert.match(Buffer.from(await earlier.arrayBuffer()).toString("latin1"), /^%PDF/, "the replaced file was not deleted");
    const current = (await jsonRequest(`/api/coordinator/company-records/${company.id}/page`, { headers: authHeaders(coordinatorToken) })).body.company;
    assert.deepEqual([current.moa_file, current.moa_notarized, current.moa_notarized_on], ["moa-2027.png", false, null]);
    // Another company's version id, and anyone but a coordinator: not found / refused.
    assert.equal((await jsonRequest(`/api/coordinator/company-records/${company.id}/moa/history/999999999`, { headers: authHeaders(coordinatorToken) })).response.status, 404);
    assert.equal((await jsonRequest(`/api/coordinator/company-records/${company.id}/moa/history`, { headers: authHeaders(studentToken) })).response.status, 403);
    assert.equal((await jsonRequest(`/api/coordinator/company-records/${company.id}/moa/history/${versions[0].id}`, { headers: authHeaders(studentToken) })).response.status, 403);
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
  assert.equal(PRIVACY_NOTICE.placeholder, false, "the notice includes the university's retention terms and DPO contact");
  assert.match(text, /dataprivacy@psu\.edu\.ph/);
  assert.ok(!/\[[A-Z][^\]]*\]/.test(text), "no bracketed placeholder gaps remain");
});

test("production warns the office and the administrator of missing privacy settings, and only production", async () => {
  require("tsx/cjs");
  const { privacyWarnings } = require("../src/services/systemStatus.ts");
  assert.deepEqual(privacyWarnings({ NODE_ENV: "development" }), { production: false, warnings: [] });
  const bare = privacyWarnings({ NODE_ENV: "production" });
  assert.equal(bare.production, true);
  assert.equal(bare.warnings.length, 2, "consent and photo retention");
  assert.match(bare.warnings.join(" "), /PRIVACY_CONSENT_REQUIRED/);
  assert.match(bare.warnings.join(" "), /PHOTO_RETENTION_DAYS/);
  const set = privacyWarnings({ NODE_ENV: "production", PRIVACY_CONSENT_REQUIRED: "true", PHOTO_RETENTION_DAYS: "90" });
  assert.deepEqual(set.warnings.length, 0, "all production privacy settings are configured");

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

/*
| 2026-12-14: the messaging composer and the life-data profile (commit 1af33f9), checked live.
*/

test("the composer's recipient list answers every messaging role, and lists only saved views the reader may see", async () => {
  const path = "/api/messages/recipients/options";
  const asStudent = await jsonRequest(path, { headers: authHeaders(studentToken) });
  assert.equal(asStudent.response.status, 200, JSON.stringify(asStudent.body));
  assert.equal(asStudent.body.can_group, false);
  assert.deepEqual(asStudent.body.saved_views, []);

  const supervisor = await supervisorSession();
  const asSupervisor = await jsonRequest(`${path}?q=a`, { headers: authHeaders(supervisor.token) });
  assert.equal(asSupervisor.response.status, 200, JSON.stringify(asSupervisor.body));
  assert.deepEqual(asSupervisor.body.registries, ["trainees"]);

  // A coordinator's answer used to fail on a column filter_views does not have (owner_id).
  const asCoordinator = await jsonRequest(`${path}?q=a`, { headers: authHeaders(coordinatorToken) });
  assert.equal(asCoordinator.response.status, 200, JSON.stringify(asCoordinator.body));
  assert.ok(Array.isArray(asCoordinator.body.saved_views));
  const listed = await jsonRequest("/api/filter-views", { headers: authHeaders(coordinatorToken) });
  const visible = new Set(listed.body.views.map((v) => v.id));
  for (const view of asCoordinator.body.saved_views) {
    assert.ok(visible.has(view.id), `saved view ${view.id} is not one /api/filter-views shows this coordinator`);
    assert.deepEqual(Object.keys(view).sort(), ["id", "name", "registry", "spec"]);
  }
});

test("form prefill: a student reads only their own, staff only inside their scope", async () => {
  const id = encodeURIComponent(student.student_id);
  const own = await jsonRequest(`/api/students/${id}/form-prefill`, { headers: authHeaders(studentToken) });
  assert.equal(own.response.status, 200, JSON.stringify(own.body));
  assert.equal(own.body.profile.student_id, student.student_id);
  for (const key of ["academics", "placement", "contacts", "missing_profile_fields"]) assert.ok(key in own.body, key);
  assert.equal(
    (await jsonRequest("/api/students/SOMEONE-ELSE/form-prefill", { headers: authHeaders(studentToken) })).response.status,
    403
  );
  const supervisor = await supervisorSession();
  assert.equal((await jsonRequest(`/api/students/${id}/form-prefill`, { headers: authHeaders(supervisor.token) })).response.status, 403);
  assert.equal((await jsonRequest(`/api/students/${id}/form-prefill`, { headers: authHeaders(coordinatorToken) })).response.status, 200);
});

test("a date of birth must be a real day: refused with a sentence, not a server error", async (t) => {
  if (needsWrites(t)) return;
  const id = encodeURIComponent(student.student_id);
  const put = (body) => jsonRequest(`/api/students/${id}/personal`, jsonBody(studentToken, "PUT", body));
  for (const bad of ["2001-02-31", "2001-13-01", "2001-00-10"]) {
    const answer = await put({ date_of_birth: bad });
    assert.equal(answer.response.status, 400, `${bad}: ${JSON.stringify(answer.body)}`);
  }
});
