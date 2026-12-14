// Plan B Task 9: supervisor and company profiles (migration 099).
//
// Uses rows this file owns (B-FX-PRF-: a company on campus AC, supervisors,
// one trainee) and the AC coordinator of fixtures/org.cjs; never
// api.test.cjs's seeded people and never the fixture supervisors
// permissions.test.cjs signs in as (this file suspends and strips its own).
const assert = require("node:assert/strict");
const test = require("node:test");
const bcrypt = require("bcryptjs");
const { Client } = require("pg");
const { jsonRequest, login, authHeaders } = require("./helpers.cjs");
const { buildOrgFixture, AC_COORDINATOR } = require("./fixtures/org.cjs");

require("tsx/cjs");
const { completeness, signingBlockers, suspendedMayWrite } = require("../src/services/profileCompleteness.ts");
const { PRIVACY_NOTICE } = require("../src/services/privacy.ts");

const P = "B-FX-PRF-";
const PASSWORD = "BFxProfile123!";

async function sql(text, params = []) {
  const client = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await client.connect();
  try {
    return (await client.query(text, params)).rows;
  } finally {
    await client.end();
  }
}

function call(token, method, route, body) {
  const headers = authHeaders(token);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return jsonRequest(route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

/** The AC coordinator (and campus AC) of fixtures/org.cjs; built only when missing, as deployments.test.cjs does. */
async function orgFixture() {
  const [ready] = await sql(
    `SELECT c.id AS ac FROM campuses c
     WHERE c.code = 'AC'
       AND EXISTS (SELECT 1 FROM coordinators WHERE coordinator_id = $1 AND is_active)
       AND EXISTS (SELECT 1 FROM role_grants g WHERE g.account_kind = 'faculty' AND g.account_id = $1
                     AND g.role = 'coordinator' AND g.scope_kind = 'campus' AND g.scope_id = c.id AND g.revoked_at IS NULL)`,
    [AC_COORDINATOR.id]
  );
  return ready ? { ac: ready.ac } : { ac: (await buildOrgFixture()).campuses.ac };
}

let built;
async function world() {
  if (built) return built;
  const { ac } = await orgFixture();
  await removeOwnRows();
  const [company] = await sql(`INSERT INTO companies (name, address, is_active) VALUES ($1, 'B-FX Street, Alaminos', TRUE) RETURNING id, name`, [`${P}Company`]);
  await sql(`INSERT INTO company_campuses (company_id, campus_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [company.id, ac]);
  await sql(`DELETE FROM company_campuses WHERE company_id = $1 AND campus_id <> $2`, [company.id, ac]);
  const hash = await bcrypt.hash(PASSWORD, 4);
  const supervisor = async (key) => {
    const id = `${P}SUP-${key}`;
    await sql(
      `INSERT INTO supervisors (supervisor_id, email, password, name, company, company_id, is_active, must_change_password)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE, FALSE)`,
      [id, `${id.toLowerCase()}@internet.test`, hash, `${P}Supervisor ${key}`, company.name, company.id]
    );
    return { id, email: `${id.toLowerCase()}@internet.test` };
  };
  const supervisors = { a: await supervisor("A"), b: await supervisor("B") };
  const trainee = `${P}S-1`;
  await sql(
    `INSERT INTO students (student_id, email, password, name, is_active, campus_id, eligibility_status, supervisor_id, company_id, company)
     VALUES ($1, $2, $3, $4, TRUE, $5, 'eligible', $6, $7, $8)`,
    [trainee, `${trainee.toLowerCase()}@internet.test`, hash, `${P}Trainee`, ac, supervisors.a.id, company.id, company.name]
  );
  const coordinator = await login("coordinator", AC_COORDINATOR.email, AC_COORDINATOR.password);
  built = { ac, company, supervisors, trainee, coordinator: coordinator.token };
  return built;
}

async function removeOwnRows() {
  await sql(`DELETE FROM dtr_certifications WHERE student_id LIKE $1`, [`${P}%`]);
  await sql(`DELETE FROM final_evaluations WHERE student_id LIKE $1`, [`${P}%`]);
  await sql(`DELETE FROM attendance WHERE student_id LIKE $1`, [`${P}%`]);
  await sql(`DELETE FROM students WHERE student_id LIKE $1`, [`${P}%`]);
  await sql(`DELETE FROM supervisors WHERE supervisor_id LIKE $1`, [`${P}%`]);
  await sql(`DELETE FROM companies WHERE name LIKE $1`, [`${P}%`]);
}

test.after(removeOwnRows);

const signIn = async (w, key) => (await login("supervisor", w.supervisors[key].email, PASSWORD)).token;
const setSupervisor = (id, set, values = []) => sql(`UPDATE supervisors SET ${set} WHERE supervisor_id = $1`, [id, ...values]);

/** A supervisor who may sign everything: authority, position, specimen. */
const readyToSign = (id) =>
  setSupervisor(id, `can_sign = TRUE, authority_ref = 'Letter 1', job_title = 'Training Officer', esignature_path = 'seed:specimen', verification_status = 'unverified'`);

/** A complete FM-13 for the form in use. */
async function finalEvaluationBody(token) {
  const { body } = await call(token, "GET", "/api/evaluation-form");
  const ratings = Object.fromEntries(body.form.criteria.map((criterion) => [criterion.key, 1]));
  return { form_id: body.form.id, ratings, remarks: "B-FX profile remarks for the trainee.", outcome: {} };
}

/**
 * PUTs a final evaluation built from the live form. Other test files run at the same time and may
 * publish a new evaluation form between the read and the write; the server then rightly answers
 * "the evaluation form has changed", so the body is rebuilt from the new form and sent again.
 */
async function putFinalEvaluation(token, studentId) {
  let result;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    result = await call(token, "PUT", `/api/final-evaluations/${encodeURIComponent(studentId)}`, await finalEvaluationBody(token));
    if (!/evaluation form has changed/.test(String(result.body?.message ?? ""))) return result;
  }
  return result;
}

/** A finished, verified log in a month of its own, for certifying. */
async function verifiedLog(studentId, date) {
  await sql(
    `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status)
     VALUES ($1, $2, $2::date + TIME '08:00', $2::date + TIME '17:00', 8, 'Verified')
     ON CONFLICT (student_id, date) DO UPDATE SET status = 'Verified'`,
    [studentId, date]
  );
}

// --- completeness ---------------------------------------------------------------

const FULL = {
  name: "Pat Supervisor",
  email: "pat@x.test",
  company: "Acme",
  company_id: 1,
  privacy_consent_version: PRIVACY_NOTICE.version,
  can_sign: true,
  authority_ref: "Letter 1",
  valid_id_checked_on: "2026-01-05",
  orientation_on: "2026-01-06",
  moa_reference: "MOA-1",
  verification_status: "verified",
  job_title: null,
  esignature_path: null,
};

test("completeness lists exactly the missing required and verified fields", () => {
  // Complete: the Optional-Deferred fields (position, specimen) are not in the meter.
  assert.deepEqual(completeness(FULL), { percent: 100, missing: [] });

  const bare = completeness({
    ...FULL,
    company: null,
    company_id: null,
    privacy_consent_version: null,
    can_sign: false,
    authority_ref: null,
    valid_id_checked_on: null,
    orientation_on: null,
    moa_reference: null,
    verification_status: "unverified",
  });
  assert.deepEqual(
    bare.missing.map((item) => item.field),
    ["company", "privacy_consent", "signing_authority", "valid_id", "orientation", "moa_reference", "verification"]
  );
  assert.equal(bare.percent, Math.round((2 / 9) * 100));
  const blocks = Object.fromEntries(bare.missing.map((item) => [item.field, item.blocks]));
  assert.deepEqual(blocks.signing_authority, ["dtr_certification", "fm13"]);
  assert.deepEqual(blocks.privacy_consent, ["everything"]);
  assert.deepEqual(blocks.valid_id, ["verification"]);

  // One at a time: each takes exactly itself off the list.
  const without = (patch, field) => {
    const result = completeness({ ...FULL, ...patch });
    assert.deepEqual(result.missing.map((item) => item.field), [field], field);
    return result;
  };
  without({ privacy_consent_version: "an old notice" }, "privacy_consent");
  without({ can_sign: true, authority_ref: "  " }, "signing_authority");
  without({ can_sign: false }, "signing_authority");
  without({ valid_id_checked_on: null }, "valid_id");
  without({ orientation_on: null }, "orientation");
  without({ moa_reference: "" }, "moa_reference");
  assert.deepEqual(without({ verification_status: "suspended" }, "verification").missing[0].blocks, ["approvals"]);
  assert.equal(without({ name: " " }, "name").percent, 89);
});

test("what a suspended supervisor may still write is their own account", () => {
  assert.equal(suspendedMayWrite("GET", "/api/anything"), true);
  assert.equal(suspendedMayWrite("PUT", "/api/supervisors/SUP-1/profile"), true);
  assert.equal(suspendedMayWrite("PUT", "/api/supervisors/SUP-1/signature"), true);
  assert.equal(suspendedMayWrite("PUT", "/api/notification-preferences"), true);
  assert.equal(suspendedMayWrite("PATCH", "/api/attendance/1/status"), false);
  assert.equal(suspendedMayWrite("POST", "/api/dtr-certifications"), false);
  assert.equal(suspendedMayWrite("PUT", "/api/final-evaluations/S-1"), false);
  assert.equal(suspendedMayWrite("PUT", "/api/documents/1/review"), false);
});

test("signingBlockers names each missing field", () => {
  const can = { ...FULL, job_title: "Officer", esignature_path: "x" };
  assert.deepEqual(signingBlockers(can, "fm13"), []);
  assert.deepEqual(signingBlockers({ ...can, can_sign: false }, "dtr").length, 1);
  assert.deepEqual(signingBlockers({ ...can, job_title: " ", esignature_path: null }, "dtr"), [], "a DTR needs neither");
  const both = signingBlockers({ ...can, can_sign: false, job_title: null, esignature_path: null }, "fm13");
  assert.equal(both.length, 3);
  assert.match(both.join(" "), /signing authority/);
  assert.match(both.join(" "), /position/);
  assert.match(both.join(" "), /signature/);
  assert.match(signingBlockers({ ...can, verification_status: "suspended" }, "dtr")[0], /suspended/);
});

// --- signing --------------------------------------------------------------------

test("signing FM-13 needs position and can_sign", async () => {
  const w = await world();
  const id = w.supervisors.a.id;
  const token = await signIn(w, "a");
  const put = () => putFinalEvaluation(token, w.trainee);
  try {
    await readyToSign(id);
    await setSupervisor(id, `can_sign = FALSE`);
    let refused = await put();
    assert.equal(refused.response.status, 403);
    assert.match(refused.body.message, /signing authority/);

    await setSupervisor(id, `can_sign = TRUE, job_title = NULL`);
    refused = await put();
    assert.equal(refused.response.status, 403);
    assert.match(refused.body.message, /position/);
    assert.doesNotMatch(refused.body.message, /signing authority/, "only what is missing is named");

    await setSupervisor(id, `job_title = 'Training Officer', esignature_path = NULL`);
    refused = await put();
    assert.equal(refused.response.status, 403);
    assert.match(refused.body.message, /signature/);
    assert.equal((await sql(`SELECT 1 FROM final_evaluations WHERE student_id = $1`, [w.trainee])).length, 0, "nothing was saved");

    await readyToSign(id);
    const signed = await put();
    assert.ok([200, 201].includes(signed.response.status), JSON.stringify(signed.body));
  } finally {
    await sql(`DELETE FROM final_evaluations WHERE student_id = $1`, [w.trainee]);
  }
});

test("a supervisor draws a signature on their profile, and then can sign FM-13", async () => {
  const w = await world();
  const id = w.supervisors.b.id;
  const token = await signIn(w, "b");
  // A 600 x 200 PNG header is all the check reads.
  const png = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
  png.writeUInt32BE(600, 16);
  png.writeUInt32BE(200, 20);
  const specimen = { svg_paths: "M 1 1 L 20 20", png: `data:image/png;base64,${png.toString("base64")}` };
  await setSupervisor(id, `can_sign = TRUE, job_title = NULL, esignature_path = NULL`);

  const before = await call(token, "GET", `/api/supervisors/${encodeURIComponent(id)}/profile`);
  assert.equal(before.body.supervisor.has_esignature, false);
  // Someone else's profile and signature are not theirs to write.
  assert.equal((await call(token, "PUT", `/api/supervisors/${encodeURIComponent(w.supervisors.a.id)}/signature`, specimen)).response.status, 403);
  assert.equal((await call(token, "PUT", `/api/supervisors/${encodeURIComponent(id)}/signature`, { svg_paths: "", png: "x" })).response.status, 400);
  const saved = await call(token, "PUT", `/api/supervisors/${encodeURIComponent(id)}/signature`, specimen);
  assert.equal(saved.response.status, 200, JSON.stringify(saved.body));
  const after = await call(token, "GET", `/api/supervisors/${encodeURIComponent(id)}/profile`);
  assert.equal(after.body.supervisor.has_esignature, true);
  assert.equal(JSON.stringify(after.body).includes("seed:"), false, "the path of the file is never sent");
});

test("the profile saves the optional fields, checks them, and records the privacy agreement", async () => {
  const w = await world();
  const id = w.supervisors.b.id;
  const token = await signIn(w, "b");
  const route = `/api/supervisors/${encodeURIComponent(id)}/profile`;
  const put = (extra) => call(token, "PUT", route, { name: `${P}Supervisor B`, email: w.supervisors.b.email, ...extra });

  for (const bad of [{ max_trainees: 0 }, { max_trainees: "many" }, { work_arrangement: "orbit" }, { expertise: "web" }, { expertise: new Array(11).fill("x") }, { years_in_company: -1 }, { schedule: "x".repeat(201) }]) {
    assert.equal((await put(bad)).response.status, 400, JSON.stringify(bad).slice(0, 40));
  }
  assert.equal((await put({ privacy_consent_version: "not the notice" })).response.status, 400);

  const saved = await put({
    position: "Head of IT",
    employee_id: "E-77",
    max_trainees: 3,
    work_arrangement: "hybrid",
    expertise: ["networks", "web", "web"],
    schedule: "Mon-Fri 8-5",
    prc_license: "",
    privacy_consent_version: PRIVACY_NOTICE.version,
  });
  assert.equal(saved.response.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.supervisor.position, "Head of IT");
  assert.deepEqual(saved.body.supervisor.expertise, ["networks", "web"]);
  assert.equal(saved.body.supervisor.max_trainees, 3);
  assert.equal(saved.body.supervisor.privacy_consent_current, true);
  assert.equal(saved.body.completeness.missing.some((item) => item.field === "privacy_consent"), false);

  // Left out is kept; sent empty is cleared.
  const kept = await put({});
  assert.equal(kept.body.supervisor.position, "Head of IT");
  const cleared = await put({ position: "", employee_id: null });
  assert.equal(cleared.body.supervisor.position, null);
  assert.equal(cleared.body.supervisor.employee_id, null);
  // The first agreement keeps its time.
  const [{ at }] = await sql(`SELECT privacy_consent_at AS at FROM supervisors WHERE supervisor_id = $1`, [id]);
  await put({ privacy_consent_version: PRIVACY_NOTICE.version });
  assert.deepEqual((await sql(`SELECT privacy_consent_at AS at FROM supervisors WHERE supervisor_id = $1`, [id]))[0].at, at);
});

// --- suspended supervisors ------------------------------------------------------

test("a suspended supervisor cannot certify a DTR", async () => {
  const w = await world();
  const id = w.supervisors.a.id;
  const token = await signIn(w, "a");
  const certify = (month) => call(token, "POST", "/api/dtr-certifications", { student_id: w.trainee, month });
  await readyToSign(id);
  await verifiedLog(w.trainee, "2026-02-10");
  await verifiedLog(w.trainee, "2026-03-10");
  try {
    await setSupervisor(id, `verification_status = 'suspended'`);
    const refused = await certify("2026-02");
    assert.equal(refused.response.status, 403);
    assert.equal(refused.body.code, "SUPERVISOR_SUSPENDED");
    assert.equal((await sql(`SELECT 1 FROM dtr_certifications WHERE student_id = $1`, [w.trainee])).length, 0);

    // Restored, they certify; without the signing authority they do not, and are told.
    await setSupervisor(id, `verification_status = 'unverified', can_sign = FALSE`);
    const noAuthority = await certify("2026-02");
    assert.equal(noAuthority.response.status, 403);
    assert.match(noAuthority.body.message, /signing authority/);
    assert.equal(noAuthority.body.code, "SIGNING_BLOCKED");

    await setSupervisor(id, `can_sign = TRUE`);
    const done = await certify("2026-02");
    assert.equal(done.response.status, 201, JSON.stringify(done.body));
  } finally {
    await sql(`DELETE FROM dtr_certifications WHERE student_id = $1`, [w.trainee]);
  }
});

test("a suspended supervisor approves nothing, but can still read and keep their own profile", async () => {
  const w = await world();
  const id = w.supervisors.a.id;
  const token = await signIn(w, "a");
  await readyToSign(id);
  await sql(
    `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status)
     VALUES ($1, '2026-04-10', '2026-04-10 08:00', '2026-04-10 17:00', 8, 'Pending') ON CONFLICT (student_id, date) DO UPDATE SET status = 'Pending'`,
    [w.trainee]
  );
  const [{ log }] = await sql(`SELECT id AS log FROM attendance WHERE student_id = $1 AND date = '2026-04-10'`, [w.trainee]);
  await setSupervisor(id, `verification_status = 'suspended'`);

  const approve = await call(token, "PATCH", `/api/attendance/${log}/status`, { status: "Verified" });
  assert.equal(approve.response.status, 403);
  assert.equal(approve.body.code, "SUPERVISOR_SUSPENDED");
  assert.equal((await sql(`SELECT status FROM attendance WHERE id = $1`, [log]))[0].status, "Pending");
  assert.equal((await putFinalEvaluation(token, w.trainee)).response.status, 403);

  const profile = await call(token, "GET", `/api/supervisors/${encodeURIComponent(id)}/profile`);
  assert.equal(profile.response.status, 200);
  assert.equal(profile.body.supervisor.verification_status, "suspended");
  const own = await call(token, "PUT", `/api/supervisors/${encodeURIComponent(id)}/profile`, { name: `${P}Supervisor A`, email: w.supervisors.a.email, schedule: "Mon-Fri" });
  assert.equal(own.response.status, 200, JSON.stringify(own.body));

  await setSupervisor(id, `verification_status = 'unverified'`);
  const approved = await call(token, "PATCH", `/api/attendance/${log}/status`, { status: "Verified" });
  assert.equal(approved.response.status, 200, JSON.stringify(approved.body));
});

// --- the coordinator's side -----------------------------------------------------

test("coordinator verifies a supervisor in scope only", async () => {
  const w = await world();
  const route = (id) => `/api/coordinator/supervisors/${encodeURIComponent(id)}/verification`;
  const id = w.supervisors.b.id;
  await setSupervisor(id, `verification_status = 'unverified', can_sign = FALSE, authority_ref = NULL, valid_id_checked_on = NULL, orientation_on = NULL, moa_reference = NULL, verified_at = NULL, verified_by = NULL, privacy_consent_version = NULL, privacy_consent_at = NULL`);

  // Out of scope (a Lingayen supervisor) and missing answer alike, before the body is read.
  const [outside] = await sql(`SELECT supervisor_id FROM supervisors WHERE company_id IN (SELECT company_id FROM company_campuses WHERE campus_id <> $1) LIMIT 1`, [w.ac]);
  const outsideId = outside?.supervisor_id ?? (await sql(`SELECT supervisor_id FROM supervisors WHERE company_id IS NULL AND supervisor_id NOT LIKE $1 LIMIT 1`, [`${P}%`]))[0].supervisor_id;
  const snapshot = () => sql(`SELECT verification_status, can_sign, verified_at, orientation_on FROM supervisors WHERE supervisor_id = $1`, [outsideId]);
  const was = await snapshot();
  for (const body of [{ action: "suspend", can_sign: false, orientation_on: "2026-02-02" }, { action: "nonsense" }, {}]) {
    const out = await call(w.coordinator, "PATCH", route(outsideId), body);
    const missing = await call(w.coordinator, "PATCH", route(`${P}NOBODY`), body);
    assert.equal(out.response.status, 404, JSON.stringify(body));
    assert.deepEqual(out.body, missing.body, "out of scope and missing cannot be told apart");
  }
  assert.deepEqual(await snapshot(), was, "nothing was written outside the scope");

  // In scope: refusals first, then the record.
  assert.equal((await call(w.coordinator, "PATCH", route(id), {})).response.status, 400);
  assert.equal((await call(w.coordinator, "PATCH", route(id), { action: "nonsense" })).response.status, 400);
  assert.equal((await call(w.coordinator, "PATCH", route(id), { orientation_on: "last week" })).response.status, 400);
  assert.equal((await call(w.coordinator, "PATCH", route(id), { can_sign: "yes" })).response.status, 400);
  const noId = await call(w.coordinator, "PATCH", route(id), { action: "verify" });
  assert.equal(noId.response.status, 409, "verifying rests on a valid ID seen");
  assert.match(noId.body.message, /valid ID/);

  const checked = await call(w.coordinator, "PATCH", route(id), {
    can_sign: true,
    authority_ref: "Designation letter of 2026-01-02",
    valid_id_checked_on: "2026-01-05",
    orientation_on: "2026-01-06",
    moa_reference: "MOA-2026-14",
  });
  assert.equal(checked.response.status, 200, JSON.stringify(checked.body));
  assert.equal(checked.body.profile.can_sign, true);
  assert.deepEqual(checked.body.completeness.missing.map((item) => item.field).sort(), ["privacy_consent", "verification"].sort());

  const verified = await call(w.coordinator, "PATCH", route(id), { action: "verify" });
  assert.equal(verified.response.status, 200);
  assert.equal(verified.body.profile.verification_status, "verified");
  const [row] = await sql(`SELECT verified_by, verified_at FROM supervisors WHERE supervisor_id = $1`, [id]);
  assert.equal(row.verified_by, AC_COORDINATOR.id);
  assert.ok(row.verified_at);

  const suspended = await call(w.coordinator, "PATCH", route(id), { action: "suspend" });
  assert.equal(suspended.body.profile.verification_status, "suspended");
  assert.equal((await sql(`SELECT verified_at FROM supervisors WHERE supervisor_id = $1`, [id]))[0].verified_at, null);
  const restored = await call(w.coordinator, "PATCH", route(id), { action: "restore" });
  assert.equal(restored.body.profile.verification_status, "unverified");

  // The supervisor's page for the coordinator carries the same profile and meter.
  const page = await call(w.coordinator, "GET", `/api/coordinator/supervisors/${encodeURIComponent(id)}/page`);
  assert.equal(page.response.status, 200);
  assert.equal(page.body.supervisor.orientation_on, "2026-01-06");
  assert.ok(page.body.completeness.percent > 0);

  // Only coordinators: a supervisor cannot verify themselves.
  const own = await signIn(w, "b");
  assert.equal((await call(own, "PATCH", route(id), { action: "verify" })).response.status, 403);
});

test("a company records accreditation, place, allowances, safety notes and hours", async () => {
  const w = await world();
  const route = `/api/coordinator/company-records/${w.company.id}`;
  const base = { name: w.company.name, address: "B-FX Street, Alaminos" };
  for (const bad of [
    { accreditation_status: "maybe" },
    { accredited_on: "soon" },
    { accredited_on: "2026-05-01", accreditation_expires: "2026-04-01" },
    { safety_notes: "x".repeat(1001) },
    { municipality: 5 },
  ]) {
    assert.equal((await call(w.coordinator, "PUT", route, { ...base, ...bad })).response.status, 400, JSON.stringify(bad).slice(0, 50));
  }
  const saved = await call(w.coordinator, "PUT", route, {
    ...base,
    accreditation_status: "accredited",
    accredited_on: "2026-01-10",
    accreditation_expires: "2029-01-09",
    municipality: "Alaminos",
    province: "Pangasinan",
    allowances: "Meal allowance, PHP 150 a day",
    safety_notes: "Hard hat on the plant floor.",
    working_hours: "8:00 to 17:00",
  });
  assert.equal(saved.response.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.company.accreditation_status, "accredited");
  assert.equal(saved.body.company.accreditation_expires, "2029-01-09");
  assert.equal(saved.body.company.municipality, "Alaminos");

  // Left out is kept; sent empty is cleared.
  const kept = await call(w.coordinator, "PUT", route, base);
  assert.equal(kept.body.company.allowances, "Meal allowance, PHP 150 a day");
  const cleared = await call(w.coordinator, "PUT", route, { ...base, allowances: "" });
  assert.equal(cleared.body.company.allowances, null);

  const page = await call(w.coordinator, "GET", `${route}/page`);
  assert.equal(page.body.company.working_hours, "8:00 to 17:00");
  const list = await call(w.coordinator, "GET", "/api/coordinator/company-records");
  assert.equal(list.body.companies.find((company) => company.id === w.company.id).province, "Pangasinan");
});
