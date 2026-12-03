// Plan B Task 4: the scope holes the permission matrix found, one focused
// test each. For every one: inside the scope it works; outside it, the
// answer is exactly the answer for an id that does not exist (status and
// body), so nobody learns who is there by asking.
//
// Who acts: the fixture's program coordinator (AC BSIT grant). Inside its
// scope: the IDOR company on AC, its supervisors I1 and I2, and trainee
// I-IT. Outside: trainee I-AB (AB program, same company, same supervisor
// I1), and the IDOR-LN company on Lingayen with supervisor ILN. Only the
// fixture's Task 4 people are touched (fixtures/org.cjs): other files run
// beside this one on the same database.
const assert = require("node:assert/strict");
const test = require("node:test");
const { Client } = require("pg");
const { jsonRequest, login, authHeaders } = require("./helpers.cjs");
const { buildOrgFixture, PREFIX } = require("./fixtures/org.cjs");

require("tsx/cjs");
const { resolveScope, traineeScopeSql } = require("../src/auth/scope.ts");

const MISSING_STUDENT = `${PREFIX}NOBODY-0000`;
const MISSING_SUPERVISOR = `${PREFIX}NO-SUPERVISOR`;
const MISSING_RECORD = "999999999";
const enc = encodeURIComponent;

async function sql(text, params = []) {
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  try {
    return (await db.query(text, params)).rows;
  } finally {
    await db.end();
  }
}

function call(token, method, route, body) {
  const headers = authHeaders(token);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return jsonRequest(route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

let world;
async function setup() {
  if (world) return world;
  const fx = await buildOrgFixture();
  const coordinator = await login("coordinator", fx.coordinators.program.email, fx.coordinators.program.password);
  world = { fx, coordinator: coordinator.token };
  return world;
}

/** The answers to an out-of-scope id and a missing one are the same: `status`, and the same body. */
async function sameAsMissing(token, method, route, outside, missing, status, body) {
  const bodyFor = (id) => (typeof body === "function" ? body(id) : body);
  const out = await call(token, method, route(outside), bodyFor(outside));
  const miss = await call(token, method, route(missing), bodyFor(missing));
  assert.equal(out.response.status, status, `${method} ${route(outside)}: ${JSON.stringify(out.body)}`);
  assert.equal(miss.response.status, status, `${method} ${route(missing)}: ${JSON.stringify(miss.body)}`);
  assert.deepEqual(out.body, miss.body, `${method} ${route("<id>")}: outside and missing told apart`);
}

test("reassign moves only in-scope interns", async () => {
  const { fx, coordinator } = await setup();
  const { iLn } = fx.supervisors;
  // People of its own, made here: the fixture puts its placements back on
  // every call, and other files call it while this runs. R1 supervises R-IT
  // (BSIT, inside the scope) and R-AB (AB, outside); R2 supervises nobody.
  const stamp = Date.now().toString(36).toUpperCase();
  const r1 = `${PREFIX}SUP-R1-${stamp}`;
  const r2 = `${PREFIX}SUP-R2-${stamp}`;
  const inside = `${PREFIX}R-IT-${stamp}`;
  const outside = `${PREFIX}R-AB-${stamp}`;
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  try {
    for (const id of [r1, r2]) {
      await db.query(`INSERT INTO supervisors (supervisor_id, email, password, name, company, is_active) VALUES ($1, $2, 'x', $3, $4, TRUE)`, [
        id,
        `${id.toLowerCase()}@internet.test`,
        `${PREFIX}${id}`,
        fx.companies.idor.name,
      ]);
    }
    // Out of every term, in the same transaction (a new student joins the running term).
    await db.query("BEGIN");
    for (const [id, programId] of [[inside, fx.acBsitId], [outside, fx.acAbId]]) {
      await db.query(
        `INSERT INTO students (student_id, email, password, name, is_active, campus_id, program_id, company, supervisor_id)
         VALUES ($1, $2, 'x', $3, TRUE, $4, $5, $6, $7)`,
        [id, `${id.toLowerCase()}@internet.test`, `${PREFIX}Reassign trainee`, fx.campuses.ac, programId, fx.companies.idor.name, r1]
      );
    }
    await db.query(`UPDATE students SET term_id = NULL WHERE student_id = ANY($1)`, [[inside, outside]]);
    await db.query("COMMIT");

    const moved = await call(coordinator, "POST", `/api/coordinator/supervisors/${enc(r1)}/reassign`, { to: r2 });
    assert.equal(moved.response.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.moved, 1);
    const placed = (await db.query(`SELECT student_id, supervisor_id FROM students WHERE student_id = ANY($1)`, [[inside, outside]])).rows;
    assert.deepEqual(
      Object.fromEntries(placed.map((row) => [row.student_id, row.supervisor_id])),
      { [inside]: r2, [outside]: r1 },
      "the intern outside the scope stays"
    );
    // Now R1 has no intern inside the scope: as a supervisor who does not exist.
    await sameAsMissing(coordinator, "POST", (id) => `/api/coordinator/supervisors/${enc(id)}/reassign`, r1, MISSING_SUPERVISOR, 404, { to: r2 });
    // A supervisor outside the scope, as the one to move from or to: as a missing one.
    await sameAsMissing(coordinator, "POST", (id) => `/api/coordinator/supervisors/${enc(id)}/reassign`, iLn.id, MISSING_SUPERVISOR, 404, { to: r2 });
    await sameAsMissing(coordinator, "POST", () => `/api/coordinator/supervisors/${enc(r2)}/reassign`, iLn.id, MISSING_SUPERVISOR, 400, (id) => ({ to: id }));
    const [still] = (await db.query(`SELECT supervisor_id FROM students WHERE student_id = $1`, [inside])).rows;
    assert.equal(still.supervisor_id, r2, "a move to a supervisor outside the scope did not happen");
  } finally {
    await db.query("ROLLBACK").catch(() => undefined);
    await db.query(`DELETE FROM notifications WHERE student_id = ANY($1) OR supervisor_id = ANY($2)`, [[inside, outside], [r1, r2]]);
    await db.query(`DELETE FROM students WHERE student_id = ANY($1)`, [[inside, outside]]);
    await db.query(`DELETE FROM supervisors WHERE supervisor_id = ANY($1)`, [[r1, r2]]);
    await db.end();
  }
});

test("supervisors list is scoped", async () => {
  const { fx, coordinator } = await setup();
  const { i1, iLn } = fx.supervisors;
  const listed = await call(coordinator, "GET", `/api/coordinator/supervisors?q=${enc(`${PREFIX}SUP-I`)}`);
  assert.equal(listed.response.status, 200);
  const ids = listed.body.supervisors.map((row) => row.supervisor_id);
  assert.ok(ids.includes(i1.id), "I1 is inside the scope");
  assert.ok(!ids.includes(iLn.id), "ILN (Lingayen) is not");
  // I1's interns are counted inside the scope only: I-IT, not I-AB.
  assert.equal(Number(listed.body.supervisors.find((row) => row.supervisor_id === i1.id).intern_count), 1);
  // The search box finds only supervisors inside the scope too.
  const found = await call(coordinator, "GET", `/api/coordinator/search?q=${enc(`${PREFIX}SUP-I`)}`);
  const foundIds = found.body.results.filter((row) => row.type === "supervisor").map((row) => row.id);
  assert.ok(foundIds.includes(i1.id) && !foundIds.includes(iLn.id), JSON.stringify(foundIds));

  const page = await call(coordinator, "GET", `/api/coordinator/supervisors/${enc(i1.id)}/page`);
  assert.equal(page.response.status, 200);
  await sameAsMissing(coordinator, "GET", (id) => `/api/coordinator/supervisors/${enc(id)}/page`, iLn.id, MISSING_SUPERVISOR, 404);
  // Suspend or restore, and edit: a supervisor outside the scope is not found (and is not changed).
  await sameAsMissing(coordinator, "PATCH", (id) => `/api/coordinator/supervisors/${enc(id)}/status`, iLn.id, MISSING_SUPERVISOR, 404, { is_active: true });
  await sameAsMissing(coordinator, "PUT", (id) => `/api/coordinator/supervisors/${enc(id)}`, iLn.id, MISSING_SUPERVISOR, 404, { name: `${PREFIX}${iLn.id}` });
  await sameAsMissing(coordinator, "POST", (id) => `/api/coordinator/supervisors/${enc(id)}/remind`, iLn.id, MISSING_SUPERVISOR, 404, {});

  // A supervisor linked to no company record is on Lingayen (as a company with
  // no campus is, migration 094): outside an AC grant unless they supervise
  // one of its trainees.
  const unlinked = `${PREFIX}SUP-UNLINKED-${Date.now().toString(36)}`.toUpperCase();
  await sql(`INSERT INTO supervisors (supervisor_id, email, password, name, company, is_active) VALUES ($1, $2, 'x', $3, 'B-FX no such agency', TRUE)`, [
    unlinked,
    `${unlinked.toLowerCase()}@internet.test`,
    `${PREFIX}Unlinked`,
  ]);
  try {
    await sameAsMissing(coordinator, "GET", (id) => `/api/coordinator/supervisors/${enc(id)}/page`, unlinked, MISSING_SUPERVISOR, 404);
    const all = await call(coordinator, "GET", `/api/coordinator/supervisors?q=${enc(`${PREFIX}`)}`);
    assert.ok(!all.body.supervisors.some((row) => row.supervisor_id === unlinked), "not listed");
  } finally {
    await sql(`DELETE FROM supervisors WHERE supervisor_id = $1`, [unlinked]);
  }
});

test("companies and company-records are scoped to campus", async () => {
  const { fx, coordinator } = await setup();
  const { idor, idorLn } = fx.companies;
  const records = await call(coordinator, "GET", "/api/coordinator/company-records");
  assert.equal(records.response.status, 200);
  const ids = records.body.companies.map((row) => row.id);
  assert.ok(ids.includes(idor.id), "the AC company is listed");
  assert.ok(!ids.includes(idorLn.id), "the Lingayen company is not");
  // Its students are counted inside the scope only: I-IT, not I-AB.
  assert.equal(records.body.companies.find((row) => row.id === idor.id).active_students, 1);

  const names = await call(coordinator, "GET", "/api/coordinator/companies");
  assert.equal(names.response.status, 200);
  assert.ok(names.body.companies.includes(idor.name));
  assert.ok(!names.body.companies.includes(idorLn.name));

  const page = await call(coordinator, "GET", `/api/coordinator/company-records/${idor.id}/page`);
  assert.equal(page.response.status, 200);
  assert.equal(page.body.company.students, 1);
  await sameAsMissing(coordinator, "GET", (id) => `/api/coordinator/company-records/${id}/page`, idorLn.id, MISSING_RECORD, 404);
  await sameAsMissing(coordinator, "PATCH", (id) => `/api/coordinator/company-records/${id}/status`, idorLn.id, MISSING_RECORD, 404, { is_active: true });
  await sameAsMissing(coordinator, "PUT", (id) => `/api/coordinator/company-records/${id}`, idorLn.id, MISSING_RECORD, 404, { name: idorLn.name });

  // A company the coordinator adds is on their campus, so they see it.
  const name = `${PREFIX}Added Company ${Date.now().toString(36)}`;
  try {
    const made = await call(coordinator, "POST", "/api/coordinator/company-records", { name, address: "B-FX Road" });
    assert.equal(made.response.status, 201, JSON.stringify(made.body));
    const [link] = await sql(`SELECT ARRAY_AGG(campus_id) AS campuses FROM company_campuses WHERE company_id = $1`, [made.body.company.id]);
    assert.deepEqual(link.campuses, [fx.campuses.ac]);
    const again = await call(coordinator, "GET", "/api/coordinator/company-records");
    assert.ok(again.body.companies.some((row) => row.id === made.body.company.id));
  } finally {
    await sql(`DELETE FROM companies WHERE name = $1`, [name]);
  }
});

test("HTE MOA/status/screening refuse other campus companies with 404", async () => {
  const { fx, coordinator } = await setup();
  const { idor, idorLn } = fx.companies;
  const screening = {
    screened_on: "2026-01-05",
    standing: 4,
    work_environment: 4,
    space_capacity: 4,
    safety: 4,
    decision: "pass",
    notes: "B-FX idor screening",
  };
  try {
    const inside = await call(coordinator, "POST", `/api/coordinator/company-records/${idor.id}/screenings`, screening);
    assert.equal(inside.response.status, 201, JSON.stringify(inside.body));
    await sameAsMissing(coordinator, "POST", (id) => `/api/coordinator/company-records/${id}/screenings`, idorLn.id, MISSING_RECORD, 404, screening);
    // Even a body that would be refused: the company is not found first.
    await sameAsMissing(coordinator, "POST", (id) => `/api/coordinator/company-records/${id}/screenings`, idorLn.id, MISSING_RECORD, 404, {});
    await sameAsMissing(coordinator, "GET", (id) => `/api/coordinator/company-records/${id}/screenings`, idorLn.id, MISSING_RECORD, 404);
    await sameAsMissing(coordinator, "GET", (id) => `/api/coordinator/company-records/${id}/moa`, idorLn.id, MISSING_RECORD, 404);
    await sameAsMissing(coordinator, "PUT", (id) => `/api/coordinator/company-records/${id}/moa-notarized`, idorLn.id, MISSING_RECORD, 404, { notarized: false });
    await sameAsMissing(coordinator, "PUT", (id) => `/api/coordinator/company-records/${id}/geofence`, idorLn.id, MISSING_RECORD, 404, {});
    // A screening of a company outside the scope: as one that does not exist.
    const [lnScreening] = await sql(
      `INSERT INTO company_screenings (company_id, screened_by, screened_on, standing, work_environment, space_capacity, safety, decision, notes)
       VALUES ($1, 'B-FX', '2026-01-05', 4, 4, 4, 4, 'pass', 'B-FX idor screening') RETURNING id, version`,
      [idorLn.id]
    );
    await sameAsMissing(
      coordinator,
      "PUT",
      (id) => `/api/coordinator/company-screenings/${id}`,
      lnScreening.id,
      MISSING_RECORD,
      404,
      { ...screening, expected_version: lnScreening.version }
    );
    await sameAsMissing(coordinator, "DELETE", (id) => `/api/coordinator/company-screenings/${id}`, lnScreening.id, MISSING_RECORD, 404);
    const [kept] = await sql(`SELECT COUNT(*)::int AS n FROM company_screenings WHERE id = $1`, [lnScreening.id]);
    assert.equal(kept.n, 1, "the other campus's screening is untouched");
  } finally {
    await sql(`DELETE FROM company_screenings WHERE company_id = ANY($1) AND notes LIKE 'B-FX%'`, [[idor.id, idorLn.id]]);
  }
});

test("coordinator cannot look up or message an out-of-scope student", async () => {
  const { fx, coordinator } = await setup();
  const recipient = (role) => (id) => `/api/messages/recipient/${role}/${enc(id)}`;
  const inside = await call(coordinator, "GET", recipient("student")(fx.idorTrainees.it));
  assert.equal(inside.response.status, 200);
  assert.equal(inside.body.recipient.id, fx.idorTrainees.it);
  await sameAsMissing(coordinator, "GET", recipient("student"), fx.idorTrainees.ab, MISSING_STUDENT, 404);
  await sameAsMissing(coordinator, "GET", recipient("supervisor"), fx.supervisors.iLn.id, MISSING_SUPERVISOR, 404);
  assert.equal((await call(coordinator, "GET", recipient("supervisor")(fx.supervisors.i1.id))).response.status, 200);
  const message = (role) => (id) => ({ to_role: role, to_id: id, subject: "B-FX idor", body: "B-FX idor message." });
  await sameAsMissing(coordinator, "POST", () => "/api/messages", fx.idorTrainees.ab, MISSING_STUDENT, 404, message("student"));
  await sameAsMissing(coordinator, "POST", () => "/api/messages", fx.supervisors.iLn.id, MISSING_SUPERVISOR, 404, message("supervisor"));
  const [sent] = await sql(`SELECT COUNT(*)::int AS n FROM messages WHERE recipient_id = ANY($1)`, [[fx.idorTrainees.ab, fx.supervisors.iLn.id]]);
  assert.equal(sent.n, 0, "nothing reached them");
});

test("a trainee or supervisor cannot tell someone they may not write to from nobody", async () => {
  const { fx } = await setup();
  const trainee = await login("student", fx.idorLogins.it.email, fx.idorLogins.it.password);
  const supervisor = await login("supervisor", fx.supervisors.i2.email, fx.supervisors.i2.password);
  const recipient = (role) => (id) => `/api/messages/recipient/${role}/${enc(id)}`;
  const message = (role) => (id) => ({ to_role: role, to_id: id, subject: "B-FX idor", body: "B-FX idor message." });
  // The trainee's own supervisor is I1; I2 is not theirs.
  assert.equal((await call(trainee.token, "GET", recipient("supervisor")(fx.supervisors.i1.id))).response.status, 200);
  await sameAsMissing(trainee.token, "GET", recipient("supervisor"), fx.supervisors.i2.id, MISSING_SUPERVISOR, 403);
  await sameAsMissing(trainee.token, "POST", () => "/api/messages", fx.supervisors.i2.id, MISSING_SUPERVISOR, 403, message("supervisor"));
  // I2 supervises nobody: I-IT is not theirs.
  await sameAsMissing(supervisor.token, "GET", recipient("student"), fx.idorTrainees.it, MISSING_STUDENT, 403);
  await sameAsMissing(supervisor.token, "POST", () => "/api/messages", fx.idorTrainees.it, MISSING_STUDENT, 403, message("student"));
});

test("attendance status: an out-of-scope log answers as a missing one", async () => {
  const { fx, coordinator } = await setup();
  await sameAsMissing(
    coordinator,
    "PATCH",
    (id) => `/api/attendance/${id}/status`,
    fx.records.iAb.attendanceId,
    MISSING_RECORD,
    404,
    { status: "Verified" }
  );
  const [log] = await sql(`SELECT status FROM attendance WHERE id = $1`, [fx.records.iAb.attendanceId]);
  assert.equal(log.status, "Pending", "the log outside the scope is not decided");
});

test("announcement recipients never leave scope", async () => {
  const { fx, coordinator } = await setup();
  const title = `B-FX idor announcement ${Date.now().toString(36)}`;
  try {
    // Company IDOR has I-IT (inside) and I-AB (outside), and supervisors I1 and I2 (inside).
    const sent = await call(coordinator, "POST", "/api/coordinator/announcements", {
      title,
      message: "B-FX idor announcement.",
      audience: "everyone",
      company: fx.companies.idor.name,
    });
    assert.equal(sent.response.status, 201, JSON.stringify(sent.body));
    assert.equal(sent.body.announcement.recipients, 3, "I-IT, I1 and I2");
    const reached = await sql(`SELECT student_id, supervisor_id FROM notifications WHERE title = $1`, [`Announcement: ${title}`]);
    assert.deepEqual(reached.map((row) => row.student_id).filter(Boolean), [fx.idorTrainees.it]);
    // Company IDOR-LN is outside: nobody to send it to.
    const outside = await call(coordinator, "POST", "/api/coordinator/announcements", {
      title,
      message: "B-FX idor announcement.",
      audience: "everyone",
      company: fx.companies.idorLn.name,
    });
    assert.equal(outside.response.status, 409, JSON.stringify(outside.body));
  } finally {
    await sql(`DELETE FROM notifications WHERE title = $1`, [`Announcement: ${title}`]);
    await sql(`DELETE FROM announcements WHERE title = $1`, [title]);
  }
});

test("the Terms page counts only the students inside the scope, as monitoring does", async () => {
  const { fx, coordinator } = await setup();
  // A term of its own, long over (so no student made meanwhile joins it), with
  // one trainee inside the scope (BSIT) and one outside (AB), both on AC.
  const stamp = Date.now().toString(36).toUpperCase();
  const people = [`${PREFIX}T-IT-${stamp}`, `${PREFIX}T-AB-${stamp}`];
  const [term] = await sql(
    `INSERT INTO terms (name, start_date, end_date) VALUES ($1, '2020-01-06', '2020-05-29') RETURNING id`,
    [`${PREFIX}idor term ${stamp}`]
  );
  try {
    for (const [id, programId] of [[people[0], fx.acBsitId], [people[1], fx.acAbId]]) {
      await sql(
        `INSERT INTO students (student_id, email, password, name, is_active, campus_id, program_id, term_id)
         VALUES ($1, $2, 'x', $3, TRUE, $4, $5, $6)`,
        [id, `${id.toLowerCase()}@internet.test`, `${PREFIX}Term trainee`, fx.campuses.ac, programId, term.id]
      );
    }
    const terms = await call(coordinator, "GET", "/api/coordinator/terms");
    assert.equal(terms.response.status, 200);
    const mine = terms.body.terms.find((row) => row.id === term.id);
    assert.equal(mine.students, 1, "only the BSIT trainee is counted");
    assert.equal(mine.active_students, 1);
    // Every term's count is what monitoring lists for it, for this reader.
    const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
    await db.connect();
    try {
      const scope = await resolveScope(db, { role: "coordinator", id: fx.coordinators.program.id });
      const inScope = traineeScopeSql(scope, "s", 1);
      for (const row of terms.body.terms) {
        const [counted] = (
          await db.query(
            `SELECT COUNT(*)::int AS students, COUNT(*) FILTER (WHERE s.is_active)::int AS active
             FROM students s WHERE s.term_id = $1 AND ${inScope.sql}`,
            [row.id, ...inScope.values]
          )
        ).rows;
        assert.equal(row.students, counted.students, `${row.name}: students`);
        assert.equal(row.active_students, counted.active, `${row.name}: active students`);
      }
    } finally {
      await db.end();
    }
    const monitored = await call(coordinator, "GET", `/api/coordinator/monitoring?term=${term.id}`);
    assert.equal(monitored.response.status, 200);
    assert.deepEqual(monitored.body.students.map((row) => row.student_id), [people[0]], "monitoring lists the same one");
  } finally {
    await sql(`DELETE FROM students WHERE student_id = ANY($1)`, [people]);
    await sql(`DELETE FROM terms WHERE id = $1`, [term.id]);
  }
});
