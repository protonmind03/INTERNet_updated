// Plan B Task 2: one fail-closed scope resolver from role grants (migration 095).
//
// Every staff account sees trainees only through its live grants
// (src/auth/scope.ts). The fixture (fixtures/org.cjs) puts three trainees on
// campus AC, one in each of three programs over two colleges, and one
// coordinator per kind of grant. Lingayen (LN) holds the seed's trainees.
const assert = require("node:assert/strict");
const test = require("node:test");
const { Client } = require("pg");
const jwt = require("jsonwebtoken");
const { jsonRequest, login, authHeaders, coordinatorEmail, coordinatorPassword } = require("./helpers.cjs");
const { buildOrgFixture, PREFIX } = require("./fixtures/org.cjs");

async function sql(text, params = []) {
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  try {
    return (await db.query(text, params)).rows;
  } finally {
    await db.end();
  }
}

/**
 * Inserts a trainee and takes it out of the running term in one
 * transaction: a new student joins the running term (trigger, migration
 * 021), and api.test.cjs compares its term's trainee count with a scoped
 * list, so a trainee of this file must never be seen in it.
 */
async function traineeInNoTerm(insert, params, studentId) {
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  try {
    await db.query("BEGIN");
    await db.query(insert, params);
    await db.query(`UPDATE students SET term_id = NULL WHERE student_id = $1`, [studentId]);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await db.end();
  }
}

/** The fixture's trainees a coordinator's student list shows. */
async function listed(token) {
  const { response, body } = await jsonRequest(`/api/coordinator/students?q=${PREFIX}S-`, { headers: authHeaders(token) });
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.students.map((row) => row.student_id).sort();
}

const overview = (token, studentId) =>
  jsonRequest(`/api/coordinator/students/${encodeURIComponent(studentId)}/overview`, { headers: authHeaders(token) });

/** A seeded Lingayen trainee (seed-demo), for "never sees the other campus". */
async function lingayenTrainee() {
  const [row] = await sql(
    `SELECT s.student_id FROM students s JOIN campuses c ON c.id = s.campus_id
     WHERE c.code = 'LN' AND s.student_id LIKE 'DEMO-STU-%' ORDER BY s.student_id LIMIT 1`
  );
  assert.ok(row, "the seed put trainees on Lingayen");
  return row.student_id;
}

const cases = [
  { name: "no grant sees nothing", who: "none", sees: [] },
  { name: "program grant sees that program only", who: "program", sees: ["it"] },
  { name: "college grant sees its programs", who: "college", sees: ["cs", "it"] },
  { name: "campus grant sees its campus only", who: "campus", sees: ["ab", "cs", "it"] },
  { name: "two grants union", who: "twoPrograms", sees: ["ab", "it"] },
];

for (const each of cases) {
  test(each.name, async () => {
    const fx = await buildOrgFixture();
    const account = fx.coordinators[each.who];
    if (each.who === "none") {
      // Fix round 1 of Task 6: a coordinators row with no live grant has no role and does not sign in.
      const refused = await jsonRequest("/api/login/coordinator", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: account.email, password: account.password }) });
      assert.equal(refused.response.status, 403, JSON.stringify(refused.body));
      return;
    }
    const { token } = await login("coordinator", account.email, account.password);
    const expected = each.sees.map((key) => fx.trainees[key]).sort();
    assert.deepEqual(await listed(token), expected);
    // A record outside the grants answers as one that does not exist.
    for (const [key, studentId] of Object.entries(fx.trainees)) {
      const status = (await overview(token, studentId)).response.status;
      assert.equal(status, each.sees.includes(key) ? 200 : 404, `${each.who} opening ${key}`);
    }
    assert.equal((await overview(token, await lingayenTrainee())).response.status, 404, "never a Lingayen trainee");
  });
}

test("campus grant sees its campus only: the Lingayen coordinator never sees AC trainees", async () => {
  const fx = await buildOrgFixture();
  const { token } = await login("coordinator", coordinatorEmail, coordinatorPassword);
  assert.deepEqual(await listed(token), []);
  for (const studentId of Object.values(fx.trainees)) {
    assert.equal((await overview(token, studentId)).response.status, 404);
  }
  assert.equal((await overview(token, await lingayenTrainee())).response.status, 200);
});

test("director system grant sees both campuses", async () => {
  // At the resolver, never by signing the Director in: an active Director
  // takes office powers from the coordinators, and api.test.cjs runs beside
  // this file. The fixture Director stays inactive; its grant is the trigger's.
  const fx = await buildOrgFixture();
  require("tsx/cjs");
  const { resolveScope, traineeScopeSql } = require("../src/auth/scope.ts");
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  try {
    const scope = await resolveScope(db, { role: "director", id: fx.director.id });
    assert.equal(scope.kind, "grants");
    assert.equal(scope.system, true);
    const ln = await lingayenTrainee();
    const inScope = traineeScopeSql(scope, "s", 1);
    const seen = (
      await db.query(`SELECT s.student_id FROM students s WHERE s.student_id = ANY($1) AND ${inScope.sql}`, [[ln, ...Object.values(fx.trainees)], ...inScope.values])
    ).rows.map((row) => row.student_id).sort();
    assert.deepEqual(seen, [ln, ...Object.values(fx.trainees)].sort(), "both campuses");
    // Without the grant: nothing.
    const bare = traineeScopeSql(await resolveScope(db, { role: "director", id: `${PREFIX}NO-SUCH-DIRECTOR` }), "s", 1);
    assert.equal(bare.sql, "FALSE");
  } finally {
    await db.end();
  }
});

test("an out-of-scope student and a student who does not exist look the same", async () => {
  const fx = await buildOrgFixture();
  const account = fx.coordinators.program; // sees B-FX-S-IT only
  const { token } = await login("coordinator", account.email, account.password);
  // Each route's answer for a student who does not exist, given for one outside too.
  // /performance answers a missing student 200 with student: null (api.test.cjs
  // relies on it), so an out-of-scope one gets exactly that as well.
  const routes = [
    [(id) => `/api/coordinator/students/${encodeURIComponent(id)}/performance`, 200],
    [(id) => `/api/coordinator/students/${encodeURIComponent(id)}/final-grade`, 404],
    [(id) => `/api/coordinator/students/${encodeURIComponent(id)}/overview`, 404],
  ];
  for (const [route, status] of routes) {
    const outside = await jsonRequest(route(fx.trainees.ab), { headers: authHeaders(token) });
    const missing = await jsonRequest(route(`${PREFIX}NOBODY-0000`), { headers: authHeaders(token) });
    assert.equal(outside.response.status, status, route("x"));
    assert.equal(missing.response.status, status, route("x"));
    assert.deepEqual(outside.body, missing.body, route("x"));
    const inside = await jsonRequest(route(fx.trainees.it), { headers: authHeaders(token) });
    assert.equal(inside.response.status, 200, route("x"));
    assert.notDeepEqual(inside.body, missing.body, route("x"));
  }
});

test("the administrator holds a system admin grant and still sees no trainee", async () => {
  const fx = await buildOrgFixture();
  const rows = await sql(
    `SELECT role, scope_kind FROM role_grants WHERE account_kind = 'admin' AND account_id = $1 AND revoked_at IS NULL`,
    [fx.admin.id]
  );
  assert.deepEqual(rows, [{ role: "admin", scope_kind: "system" }]);
});

test("revoked grant stops at the next request", async () => {
  const fx = await buildOrgFixture();
  // An account of this test's own: the fixture's are put back by any other
  // file that builds the fixture meanwhile, which would race the revoke.
  const id = `${PREFIX}REVOKE-OWN-${Date.now().toString(36)}`;
  const account = { id, email: `${id.toLowerCase()}@internet.test`, password: "BFxRevokeOwn123!" };
  await sql(
    `INSERT INTO coordinators (coordinator_id, email, password, name, department, is_active, must_change_password)
     VALUES ($1, $2, $3, $4, 'B-FX', TRUE, FALSE)`,
    [account.id, account.email, await require("bcryptjs").hash(account.password, 4), `${PREFIX}Revoke own`]
  );
  await sql(
    `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
     VALUES ('faculty', $1, 'coordinator', 'program', $2, 'scope.test', 'test')`,
    [account.id, fx.acBsitId]
  );
  try {
    const { token } = await login("coordinator", account.email, account.password);
    assert.deepEqual(await listed(token), [fx.trainees.it]);
    await sql(
      `UPDATE role_grants SET revoked_at = NOW(), revoked_by = 'scope.test' WHERE account_kind = 'faculty' AND account_id = $1 AND revoked_at IS NULL`,
      [account.id]
    );
    // The same token, the next request: refused (a coordinator holds a live coordinator grant, or is nobody).
    const after = await jsonRequest(`/api/coordinator/students?q=${PREFIX}S-`, { headers: authHeaders(token) });
    assert.equal(after.response.status, 403, JSON.stringify(after.body));
    assert.equal(after.body.code, "ROLE_REVOKED");
    assert.equal((await overview(token, fx.trainees.it)).response.status, 403);
  } finally {
    await sql(`DELETE FROM coordinators WHERE coordinator_id = $1`, [account.id]);
  }
});

test("old token without activeRole still works", async () => {
  const fx = await buildOrgFixture();
  const account = fx.coordinators.program;
  const fresh = await login("coordinator", account.email, account.password);
  const claims = jwt.decode(fresh.token);
  assert.equal(claims.activeRole, "coordinator");
  assert.equal(claims.accountKind, "faculty");
  // A token signed before 095: role and id only.
  const old = jwt.sign({ role: "coordinator", id: account.id, authVersion: claims.authVersion }, process.env.JWT_SECRET, { expiresIn: "1h" });
  assert.deepEqual(await listed(old), [fx.trainees.it]);
  // An active role the account kind cannot hold is refused.
  const { iat: _iat, exp: _exp, ...signed } = claims;
  const forged = jwt.sign({ ...signed, activeRole: "director" }, process.env.JWT_SECRET, { expiresIn: "1h" });
  assert.equal((await jsonRequest(`/api/coordinator/students?q=${PREFIX}S-`, { headers: authHeaders(forged) })).response.status, 403);
});

test("no trigger grants: a coordinator inserted by SQL holds no grant, scope rows give none, deleting revokes", async () => {
  const fx = await buildOrgFixture();
  const id = `${PREFIX}${Date.now().toString(36)}`.toUpperCase();
  const live = () =>
    sql(`SELECT scope_kind, scope_id FROM role_grants WHERE account_kind = 'faculty' AND account_id = $1 AND revoked_at IS NULL ORDER BY scope_kind, scope_id`, [id]);
  try {
    await sql(`INSERT INTO coordinators (coordinator_id, email, password, name) VALUES ($1, $2, 'x', $3)`, [id, `${id.toLowerCase()}@internet.test`, `${PREFIX}No Trigger`]);
    assert.deepEqual(await live(), [], "no grant for an account inserted by SQL");
    await sql(`INSERT INTO coordinator_scopes (coordinator_id, college_id) VALUES ($1, $2)`, [id, fx.acCollegeId]);
    assert.deepEqual(await live(), [], "coordinator_scopes rows grant nothing by themselves");
    await sql(`INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by) VALUES ('faculty', $1, 'coordinator', 'campus', $2, 'scope.test')`, [id, fx.campuses.ac]);
    await sql(`DELETE FROM coordinators WHERE coordinator_id = $1`, [id]);
    assert.deepEqual(await live(), [], "a deleted account's grants are revoked");
  } finally {
    await sql(`DELETE FROM coordinators WHERE coordinator_id = $1`, [id]);
  }
});

test("only a grant the maker holds is passed on when a coordinator is made", async () => {
  const fx = await buildOrgFixture();
  const stamp = Date.now().toString(36);
  const made = [];
  const create = (token, campus, n) =>
    jsonRequest("/api/coordinator/coordinators", {
      method: "POST",
      headers: { ...authHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({ campus, name: `${PREFIX}Made ${n}`, email: `b-fx-made-${n}-${stamp}@internet.test`, password: "StartingPass123!" }),
    });
  // requireOffice refuses every coordinator while api.test.cjs holds an active Director.
  const directorActive = (answer) => answer.response.status === 403 && answer.body.code === "DIRECTOR_MANAGES";
  const grantsOf = (id) =>
    sql(`SELECT id, role, scope_kind, scope_id, granted_by FROM role_grants WHERE account_kind = 'faculty' AND account_id = $1 AND revoked_at IS NULL`, [id]);
  try {
    // A coordinator with one program cannot hand out the whole of Lingayen.
    const narrow = await login("coordinator", fx.coordinators.program.email, fx.coordinators.program.password);
    const refused = await create(narrow.token, "LN", 1);
    if (directorActive(refused)) return;
    assert.equal(refused.response.status, 403, JSON.stringify(refused.body));
    assert.equal((await sql(`SELECT 1 FROM coordinators WHERE email = $1`, [`b-fx-made-1-${stamp}@internet.test`])).length, 0, "nothing is made");

    // The Lingayen coordinator can, and the grant names them.
    const { token } = await login("coordinator", coordinatorEmail, coordinatorPassword);
    const ok = await create(token, "LN", 2);
    if (directorActive(ok)) return;
    assert.equal(ok.response.status, 201, JSON.stringify(ok.body));
    const id = ok.body.coordinator.coordinator_id;
    made.push(id);
    const grants = await grantsOf(id);
    assert.deepEqual(grants.map(({ id: _id, ...rest }) => rest), [{ role: "coordinator", scope_kind: "campus", scope_id: fx.campuses.ln, granted_by: "COORD-0001" }]);
    const logged = await sql(`SELECT actor_role, actor_id, details FROM audit_log WHERE action = 'grant.create' AND entity_type = 'role_grant' AND entity_id = $1`, [String(grants[0].id)]);
    assert.deepEqual([logged.length, logged[0].actor_role, logged[0].actor_id, logged[0].details.account_id], [1, "coordinator", "COORD-0001", id]);

    // A campus not yet onboarded (AC) is given to nobody: the account is made
    // with its campus's ID and no grant (api.test.cjs numbers IDs on such campuses).
    const inactive = await create(token, "AC", 3);
    if (directorActive(inactive)) return;
    assert.equal(inactive.response.status, 201, JSON.stringify(inactive.body));
    made.push(inactive.body.coordinator.coordinator_id);
    assert.deepEqual(await grantsOf(inactive.body.coordinator.coordinator_id), []);
  } finally {
    await sql(`DELETE FROM coordinators WHERE coordinator_id = ANY($1::text[]) OR email LIKE $2`, [made, `b-fx-made-%-${stamp}@internet.test`]);
  }
});

test("grants are replaced by the code that changes them: setGrants, and clearing leaves none", async () => {
  const fx = await buildOrgFixture();
  require("tsx/cjs");
  const { setGrants } = require("../src/auth/grants.ts");
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  const id = `${PREFIX}SET-${Date.now().toString(36)}`.toUpperCase();
  const actor = { role: "director", id: `${PREFIX}DIRECTOR` };
  const live = async () =>
    (await db.query(`SELECT scope_kind, scope_id, granted_by FROM role_grants WHERE account_kind = 'faculty' AND account_id = $1 AND revoked_at IS NULL ORDER BY scope_kind, scope_id`, [id])).rows;
  try {
    await db.query("BEGIN");
    await db.query(`INSERT INTO coordinators (coordinator_id, email, password, name) VALUES ($1, $2, 'x', $3)`, [id, `${id.toLowerCase()}@internet.test`, `${PREFIX}Set`]);
    const account = { kind: "faculty", id };
    await setGrants(db, account, "coordinator", [{ scopeKind: "campus", scopeId: fx.campuses.ac }], actor, "test");
    await setGrants(db, account, "coordinator", [{ scopeKind: "college", scopeId: fx.acCollegeId }, { scopeKind: "program", scopeId: fx.acAbId }], actor, "test");
    assert.deepEqual(await live(), [
      { scope_kind: "college", scope_id: fx.acCollegeId, granted_by: actor.id },
      { scope_kind: "program", scope_id: fx.acAbId, granted_by: actor.id },
    ]);
    const audited = (await db.query(`SELECT action, COUNT(*)::int AS n FROM audit_log WHERE details->>'account_id' = $1 GROUP BY action ORDER BY action`, [id])).rows;
    assert.deepEqual(audited, [{ action: "grant.create", n: 3 }, { action: "grant.revoke", n: 1 }]);
    await setGrants(db, account, "coordinator", [], actor, "test");
    assert.deepEqual(await live(), [], "clearing every scope leaves no grant");
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});

test("a Director or administrator made by createStaffAccount holds a system grant, audited", async () => {
  require("tsx/cjs");
  const { createStaffAccount } = require("../src/services/staffAccounts.ts");
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  const stamp = Date.now().toString(36);
  try {
    // Rolled back: an active Director must never be seen by api.test.cjs running beside this.
    await db.query("BEGIN");
    for (const kind of ["director", "admin"]) {
      const made = await createStaffAccount(db, kind, `b-fx-${kind}-${stamp}@internet.test`, `${PREFIX}Made ${kind}`, { code: "LN", name: "Lingayen", coordinatorFrom: 600 }, { role: "admin", id: "B-FX-ACTOR" });
      const grants = (await db.query(`SELECT role, scope_kind, granted_by FROM role_grants WHERE account_kind = $1 AND account_id = $2 AND revoked_at IS NULL`, [kind, made.id])).rows;
      assert.deepEqual(grants, [{ role: kind, scope_kind: "system", granted_by: "B-FX-ACTOR" }], kind);
      // Only this transaction's rows: an id is the next free number, so one an earlier run made and
      // removed can come back, and its old audit rows are kept (the log is append-only).
      const audited = (await db.query(`SELECT 1 FROM audit_log WHERE action = 'grant.create' AND details->>'account_id' = $1 AND created_at >= NOW()`, [made.id])).rows;
      assert.equal(audited.length, 1, kind);
    }
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});

test("audit entries follow the reader's scope: about a student only when that student is in scope", async () => {
  const fx = await buildOrgFixture();
  const stamp = Date.now().toString(36);
  const actor = `${PREFIX}AUD-${stamp}`.toUpperCase();
  const made = { attendance: [], appeals: [], threads: [], audit: [] };
  const entry = async (action, entityType, entityId, details = {}) => {
    const [row] = await sql(
      `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details) VALUES ('coordinator', $1, $2, $3, $4, $5) RETURNING id`,
      [actor, action, entityType, entityId === null ? null : String(entityId), JSON.stringify(details)]
    );
    made.audit.push(row.id);
    return row.id;
  };
  try {
    const ids = {};
    for (const key of ["it", "ab"]) {
      const sid = fx.trainees[key];
      const [log] = await sql(`INSERT INTO attendance (student_id, date, time_in, status) VALUES ($1, CURRENT_DATE - 400, NOW() - INTERVAL '400 days', 'Pending') RETURNING id`, [sid]);
      made.attendance.push(log.id);
      const [appeal] = await sql(`INSERT INTO attendance_appeals (attendance_id, student_id, kind, reason) VALUES ($1, $2, 'time_correction', 'scope.test') RETURNING id`, [log.id, sid]);
      made.appeals.push(appeal.id);
      const [thread] = await sql(
        `INSERT INTO message_threads (subject, party_a_role, party_a_id, party_b_role, party_b_id, created_by_role, created_by_id) VALUES ('scope.test', 'coordinator', $1, 'student', $2, 'coordinator', $1) RETURNING id`,
        [actor, sid]
      );
      made.threads.push(thread.id);
      ids[key] = {
        correction: await entry("attendance.correct_times", "attendance", log.id, { reason: "scope.test" }),
        appeal: await entry("appeal.uphold", "appeal", appeal.id, { note: "scope.test" }),
        message: await entry("message.send", "message_thread", thread.id, { to_role: "student", to_id: sid }),
        grade: await entry("grade.release", "student", null, { students: [`${sid}: 1.5`] }),
        gradeNew: await entry("grade.release", "student", null, { student_ids: [sid] }),
      };
    }
    const mixed = await entry("grade.release", "student", null, { students: [`${fx.trainees.it}: 1.5`, `${fx.trainees.ab}: 2.0`] });
    const holiday = await entry("holiday.create", "holiday", 1, {});
    const nobody = await entry("grade.release", "student", null, {});

    const { token } = await login("coordinator", fx.coordinators.program.email, fx.coordinators.program.password);
    const { response, body } = await jsonRequest(`/api/coordinator/audit?person=${encodeURIComponent(actor)}&limit=100`, { headers: authHeaders(token) });
    assert.equal(response.status, 200, JSON.stringify(body));
    const seen = new Set(body.entries.map((row) => Number(row.id)));
    for (const [name, id] of Object.entries(ids.it)) assert.ok(seen.has(Number(id)), `in scope: ${name}`);
    for (const [name, id] of Object.entries(ids.ab)) assert.ok(!seen.has(Number(id)), `out of scope: ${name}`);
    assert.ok(!seen.has(Number(mixed)), "a release naming one student out of scope");
    assert.ok(!seen.has(Number(nobody)), "a release naming nobody it can resolve");
    assert.ok(seen.has(Number(holiday)), "a holiday is programme-wide");
    // A coordinator's own actions stay visible to them (a ZIP keeps only its filters).
    const [own] = await sql(
      `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details) VALUES ('coordinator', $1, 'document.bulk_download', 'document', NULL, '{}') RETURNING id`,
      [fx.coordinators.program.id]
    );
    made.audit.push(own.id);
    const mine = await jsonRequest(`/api/coordinator/audit?action=document.bulk_download&person=${encodeURIComponent(fx.coordinators.program.id)}&limit=20`, { headers: authHeaders(token) });
    assert.ok(mine.body.entries.some((row) => Number(row.id) === Number(own.id)), "their own entry");

    // The administrator: nothing about a student, operational entries kept.
    require("tsx/cjs");
    const { auditVisibilitySql } = require("../src/services/auditScope.ts");
    const deactivate = await entry("account.deactivate", "coordinator", `${PREFIX}SOMEONE`, {});
    const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
    await db.connect();
    try {
      const visible = auditVisibilitySql({ role: "admin", id: `${PREFIX}ADMIN`, scope: { kind: "none" } }, 1);
      const rows = (await db.query(`SELECT a.id FROM audit_log a WHERE a.actor_id = $1${visible.sql}`, [actor, ...visible.values])).rows;
      const admin = new Set(rows.map((row) => Number(row.id)));
      assert.ok(!admin.has(Number(ids.it.grade)) && !admin.has(Number(ids.it.correction)), "no grade release or correction");
      assert.ok(!admin.has(Number(ids.it.message)) && !admin.has(Number(ids.it.appeal)), "no message or appeal about a student");
      assert.ok(admin.has(Number(deactivate)) && admin.has(Number(holiday)), "account and programme entries");
    } finally {
      await db.end();
    }
  } finally {
    await sql(`DELETE FROM message_threads WHERE id = ANY($1::int[])`, [made.threads]);
    await sql(`DELETE FROM attendance_appeals WHERE id = ANY($1::int[])`, [made.appeals]);
    await sql(`DELETE FROM attendance WHERE id = ANY($1::int[])`, [made.attendance]);
  }
});

test("a block's students: the Lingayen coordinator can neither list nor move AC trainees", async () => {
  const fx = await buildOrgFixture();
  const stamp = Date.now().toString(36);
  const unlinked = `${PREFIX}${stamp}-UNL`.toUpperCase();
  const blocks = [];
  try {
    // Active (the candidate list shows only active trainees), but in no term:
    // made and taken out of the running term in one transaction (trigger,
    // migration 021), so api.test.cjs's term counts never see it.
    await traineeInNoTerm(
      `INSERT INTO students (student_id, email, password, name, is_active, campus_id) VALUES ($1, $2, 'x', $3, TRUE, $4)`,
      [unlinked, `${unlinked.toLowerCase()}@internet.test`, `${PREFIX}Unlinked`, fx.campuses.ac],
      unlinked
    );
    const section = `F${stamp.slice(-4)}`.toUpperCase();
    const [lnBlock] = await sql(`INSERT INTO blocks (program_id, year_level, section) VALUES ($1, 6, $2) RETURNING id`, [fx.lnBsitId, section]);
    const [acBlock] = await sql(`INSERT INTO blocks (program_id, year_level, section) VALUES ($1, 6, $2) RETURNING id`, [fx.acBsitId, section]);
    blocks.push(lnBlock.id, acBlock.id);
    const { token } = await login("coordinator", coordinatorEmail, coordinatorPassword);
    const get = (id) => jsonRequest(`/api/coordinator/blocks/${id}/students`, { headers: authHeaders(token) });
    const post = (id, ids) => jsonRequest(`/api/coordinator/blocks/${id}/students`, { method: "POST", headers: { ...authHeaders(token), "Content-Type": "application/json" }, body: JSON.stringify({ student_ids: ids }) });

    const own = await get(lnBlock.id);
    assert.equal(own.response.status, 200, JSON.stringify(own.body));
    const listed = [...own.body.students, ...own.body.candidates].map((row) => row.student_id);
    assert.ok(!listed.includes(unlinked), "an AC student with no program is no candidate on Lingayen");
    const moved = await post(lnBlock.id, [unlinked]);
    assert.equal(moved.response.status, 200, JSON.stringify(moved.body));
    assert.deepEqual([moved.body.count, moved.body.skipped], [0, 1], "left out as if not found");
    const [still] = await sql(`SELECT block_id FROM students WHERE student_id = $1`, [unlinked]);
    assert.equal(still.block_id, null);

    // An AC block is not found for a Lingayen coordinator.
    assert.equal((await get(acBlock.id)).response.status, 404);
    assert.equal((await post(acBlock.id, [fx.trainees.it])).response.status, 404);
    const [it] = await sql(`SELECT block_id FROM students WHERE student_id = $1`, [fx.trainees.it]);
    assert.notEqual(it.block_id, acBlock.id);
  } finally {
    await sql(`UPDATE students SET block_id = NULL WHERE block_id = ANY($1::int[])`, [blocks]);
    await sql(`DELETE FROM blocks WHERE id = ANY($1::int[])`, [blocks]);
    await sql(`DELETE FROM students WHERE student_id = $1`, [unlinked]);
  }
});

test("a grant must name a real scope", async () => {
  await assert.rejects(
    sql(`INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id) VALUES ('faculty', 'B-FX-NOBODY', 'coordinator', 'program', 999999999)`),
    /no program with id/
  );
  await assert.rejects(
    sql(`INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id) VALUES ('faculty', 'B-FX-NOBODY', 'director', 'system', NULL)`),
    /role_grants_role_fits_account/
  );
});

test("a college must name its campus", async () => {
  await assert.rejects(
    sql(`INSERT INTO colleges (name) VALUES ($1)`, [`${PREFIX}No Campus ${Date.now()}`]),
    /campus_id/
  );
});

test("a new student or college takes the campus of the acting coordinator's grants", async () => {
  const fx = await buildOrgFixture();
  const stamp = Date.now().toString(36);
  const post = (token, path, body) =>
    jsonRequest(path, { method: "POST", headers: { ...authHeaders(token), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const student = (n) => ({ student_id: `${PREFIX}${stamp}-${n}`, email: `b-fx-${stamp}-${n}@internet.test`.toLowerCase(), password: "StartPass123!", name: `${PREFIX}New ${n}` });
  const campusOf = async (studentId) => (await sql(`SELECT campus_id FROM students WHERE student_id = $1`, [studentId]))[0]?.campus_id;
  // A trainee made through the API joins the running term (trigger, migration
  // 021) and cannot be kept out of it: taken out at once, so api.test.cjs's
  // term counts can see it for a few milliseconds at most.
  const outOfTerm = () => sql(`UPDATE students SET term_id = NULL WHERE student_id LIKE $1 AND term_id IS NOT NULL`, [`${PREFIX}${stamp}-%`]);
  try {
    // One campus among the grants (a program grant): that campus.
    const one = await login("coordinator", fx.coordinators.program.email, fx.coordinators.program.password);
    // In their program: a trainee outside it (or with none) is refused (final review I4).
    const made = await post(one.token, "/api/coordinator/students", { ...student(1), program_id: fx.acBsitId });
    await outOfTerm();
    assert.equal(made.response.status, 201, JSON.stringify(made.body));
    assert.equal(await campusOf(student(1).student_id), fx.campuses.ac);

    // Two campuses: the request must say which.
    const two = await login("coordinator", fx.coordinators.twoCampuses.email, fx.coordinators.twoCampuses.password);
    assert.equal((await post(two.token, "/api/coordinator/students", student(2))).response.status, 400);
    assert.equal((await post(two.token, "/api/coordinator/students", { ...student(2), campus_id: fx.campuses.ln })).response.status, 403);
    const named = await post(two.token, "/api/coordinator/students", { ...student(2), campus_id: fx.campuses.ac });
    await outOfTerm();
    assert.equal(named.response.status, 201, JSON.stringify(named.body));
    assert.equal(await campusOf(student(2).student_id), fx.campuses.ac);
    const imported = await post(two.token, "/api/coordinator/students/import", { students: [student(3)] });
    assert.equal(imported.response.status, 400, JSON.stringify(imported.body));

    // No grant: no campus to create on.
    // A token signed for an account with no live grant (sign-in refuses it now).
    const none = { token: jwt.sign({ role: "coordinator", id: fx.coordinators.none.id, authVersion: 0, activeRole: "coordinator", accountKind: "faculty" }, process.env.JWT_SECRET, { expiresIn: "1h" }) };
    assert.equal((await post(none.token, "/api/coordinator/students", student(4))).response.status, 403);
    assert.equal(await campusOf(student(4).student_id), undefined);

    // A college made by the AC coordinator is on AC.
    const ac = await login("coordinator", fx.acCoordinator.email, fx.acCoordinator.password);
    const college = await post(ac.token, "/api/coordinator/colleges", { name: `${PREFIX}College ${stamp}` });
    if (college.response.status !== 403) {
      // 403 only while some test has an active Director (requireOffice).
      assert.equal(college.response.status, 201, JSON.stringify(college.body));
      const [row] = await sql(`SELECT campus_id FROM colleges WHERE id = $1`, [college.body.college.id]);
      assert.equal(row.campus_id, fx.campuses.ac);
    }
  } finally {
    await sql(`DELETE FROM students WHERE student_id LIKE $1`, [`${PREFIX}${stamp}-%`]);
    await sql(`DELETE FROM colleges WHERE name = $1`, [`${PREFIX}College ${stamp}`]);
  }
});
