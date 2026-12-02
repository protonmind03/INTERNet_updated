// Plan B Task 3: the permission matrix as data (src/auth/permissions.ts),
// one test per cell.
//
// Every cell of the matrix (role x resource x action, design B §5) is walked:
//
//   allowed  the role's representative route answers 2xx, with only rows
//            inside the role's scope; an id outside the scope answers 404,
//            exactly as an id that does not exist (nothing to tell apart);
//   none     every representative route of that resource and action
//            answers the role 403.
//
// Who acts: the fixture (fixtures/org.cjs). Trainee B-FX-S-IT and its
// supervisor B-FX-SUP-A1; the coordinator with one program grant (AC BSIT),
// who sees S-IT and not S-CS. Outside the scope: S-CS and its supervisor
// B-FX-SUP-B1, and a Lingayen company and supervisor from the seed.
//
// Not through the API:
// - the Director and the administrator: their allowed cells are checked at
//   the resolver (can() and resolveScope on the inactive fixture accounts).
//   Signing either in would need an active account, and an active Director
//   or administrator takes powers from the coordinators while api.test.cjs
//   runs beside this file. Their "none" cells are checked through the API
//   with a signed token: the role gate must refuse it (403 without
//   SESSION_INVALID, which is what an inactive account would get past it).
// - the Instructor: the role cannot sign in until Task 6 (role not sign-in
//   capable until Task 6); its rows are checked with can() only.
// - cells whose routes do not exist yet (NO_ROUTE_YET, with the reason).
//
// KNOWN_GAPS are the cells that fail today: the scope holes Task 4 closes.
// The last test asserts the failing cells are exactly these, so a new hole
// and a silently fixed one both fail. Task 4 leaves it empty.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { Client } = require("pg");
const jwt = require("jsonwebtoken");
const { jsonRequest, login, authHeaders } = require("./helpers.cjs");
const { buildOrgFixture, PREFIX } = require("./fixtures/org.cjs");

require("tsx/cjs");
const permissions = require("../src/auth/permissions.ts");
const { resolveScope, traineeScopeSql } = require("../src/auth/scope.ts");
const { RULES, can, ROUTE_PERMISSIONS, permissionFor, ROLES, requirePermission, permissionMatrixMarkdown } = permissions;

/**
 * The cells that fail today, each with why. Task 4 empties this.
 *
 * Scope holes (a coordinator reaches outside the grant, or can tell an
 * out-of-scope record from a missing one):
 */
const SCOPE_HOLES = {
  "coordinator trainee.read": "GET /api/messages/recipient/student/:id answers 200 for a trainee outside the grant (messages.ts refusal)",
  "coordinator attendance.update": "PATCH /api/attendance/:id/status: an out-of-scope log answers 404 'Student not found.', a missing one 'Attendance record not found.' (scope.ts SCOPED_RECORDS)",
  "coordinator deployment.update": "POST /api/coordinator/supervisors/:supervisorId/reassign moves interns outside the grant (extensions.ts reassign)",
  "coordinator company.read": "company-records, companies and company-records/:id/page show Lingayen companies to an AC grant",
  "coordinator company.update": "POST /api/coordinator/company-records/:id/screenings records a screening on a Lingayen company (htes.ts)",
  "coordinator supervisorProfile.read": "GET /api/coordinator/supervisors and supervisors/:id/page show Lingayen supervisors (server.ts supervisors list)",
  "coordinator supervisorProfile.verify": "PATCH /api/coordinator/supervisors/:supervisorId/status changes a Lingayen supervisor (server.ts, not in Task 4's list)",
  "coordinator announcement.send": "POST /api/coordinator/announcements reaches trainees outside the grant (extensions.ts recipients)",
  "student supervisorProfile.read": "GET /api/messages/recipient/supervisor/:id: another supervisor 403, a missing one 404 (messages.ts refusal)",
  "student announcement.send": "POST /api/messages to another supervisor 403, to a missing one 404 (messages.ts refusal)",
  "supervisor trainee.read": "GET /api/student/:studentId answers another trainee 403; the recipient lookup answers 403 against a missing one's 404 (messages.ts)",
  "supervisor announcement.send": "POST /api/messages to another supervisor's trainee 403, to a missing one 404 (messages.ts refusal)",
};

/*
 * Own-record routes that refuse every other id with 403 before looking it
 * up. Out of scope and missing look the same (403 both), so nothing is
 * told, but the design (B §5, §10.3) and the ruling want 404.
 */
const OWN_ROUTES_403 = {
  "student trainee.read": "GET /api/students/:studentId/profile answers another trainee 403, not 404",
  "student trainee.update": "PUT /api/students/:studentId/profile answers another trainee 403, not 404",
  "student attendance.read": "GET /api/attendance/:studentId answers another trainee 403, not 404",
  "student journal.create": "PUT /api/journals/student/:studentId/:weekStart answers another trainee 403, not 404",
  "student journal.read": "GET /api/journals/student/:studentId answers another trainee 403, not 404",
  "student evaluation.read": "GET /api/final-evaluations/:studentId answers another trainee 403, not 404",
  "student deployment.read": "GET /api/company/:studentId answers another trainee 403, not 404",
  "student company.read": "GET /api/students/:studentId/geofence answers another trainee 403, not 404",
  "supervisor attendance.read": "GET /api/time-record/:studentId/header answers another supervisor's trainee 403, not 404",
  "supervisor journal.read": "GET /api/students/:studentId/daily-reports answers another supervisor's trainee 403, not 404",
  "supervisor evaluation.read": "GET /api/final-evaluations/:studentId answers another supervisor's trainee 403, not 404",
  "supervisor evaluation.create": "PUT /api/final-evaluations/:studentId answers another supervisor's trainee 403, not 404",
  "supervisor deployment.read": "GET /api/supervisor/:supervisorId/interns answers another supervisor 403, not 404",
  "supervisor supervisorProfile.read": "GET /api/supervisors/:supervisorId/profile answers another supervisor 403, not 404",
  "supervisor supervisorProfile.update": "PUT /api/supervisors/:supervisorId/profile answers another supervisor 403, not 404",
};

const KNOWN_GAPS = { ...SCOPE_HOLES, ...OWN_ROUTES_403 };

/** Cells whose route is not built yet: checked with can() only. */
const NO_ROUTE_YET = {
  "student template.read": "form templates arrive with Plan A (/api/templates)",
  "supervisor template.read": "form templates arrive with Plan A (/api/templates)",
  "coordinator template.read": "form templates arrive with Plan A (/api/templates)",
  "coordinator template.acknowledge": "form templates arrive with Plan A (/api/templates/:code/versions/:v/acknowledge)",
  "supervisor evaluation.sign": "signing FM-13 needs can_sign and position (supervisor profile, migration 099)",
  "supervisor company.read": "the supervisor's own company profile arrives with migration 099 (B2)",
  "supervisor company.update": "the supervisor's own company profile arrives with migration 099 (B2)",
};

const MISSING_STUDENT = `${PREFIX}NOBODY-0000`;
const MISSING_SUPERVISOR = `${PREFIX}NO-SUPERVISOR`;
const MISSING_RECORD = "999999999";

async function sql(text, params = []) {
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  try {
    return (await db.query(text, params)).rows;
  } finally {
    await db.end();
  }
}

const enc = encodeURIComponent;
const ok = (status) => status >= 200 && status < 300;

function call(token, method, route, body) {
  const headers = authHeaders(token);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return jsonRequest(route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

/*
| The world the probes act in: the fixture, a Lingayen company and
| supervisor from the seed (outside every AC grant), and one token per role.
*/
let world;
async function setup() {
  if (world) return world;
  const fx = await buildOrgFixture();
  const [lnCompany] = await sql(
    `SELECT c.id, c.name FROM companies c
     WHERE EXISTS (SELECT 1 FROM company_campuses cc JOIN campuses k ON k.id = cc.campus_id WHERE cc.company_id = c.id AND k.code = 'LN')
       AND NOT EXISTS (SELECT 1 FROM company_campuses cc JOIN campuses k ON k.id = cc.campus_id WHERE cc.company_id = c.id AND k.code <> 'LN')
     ORDER BY c.id LIMIT 1`
  );
  const [lnSupervisor] = await sql(
    `SELECT sup.supervisor_id FROM supervisors sup JOIN company_campuses cc ON cc.company_id = sup.company_id
     JOIN campuses k ON k.id = cc.campus_id WHERE k.code = 'LN' AND sup.is_active = TRUE ORDER BY sup.id LIMIT 1`
  );
  assert.ok(lnCompany && lnSupervisor, "the seed put a company and a supervisor on Lingayen");
  const student = await login("student", fx.traineeLogins.it.email, fx.traineeLogins.it.password);
  const supervisor = await login("supervisor", fx.supervisors.a1.email, fx.supervisors.a1.password);
  const coordinator = await login("coordinator", fx.coordinators.program.email, fx.coordinators.program.password);
  // Signed, never signed in: only the role gate is under test for these two.
  const signed = (role, id, accountKind) =>
    jwt.sign({ role, id, authVersion: 0, activeRole: role, accountKind }, process.env.JWT_SECRET, { expiresIn: "1h" });
  world = {
    fx,
    lnCompany,
    lnSupervisor: lnSupervisor.supervisor_id,
    tokens: {
      student: student.token,
      supervisor: supervisor.token,
      coordinator: coordinator.token,
      director: signed("director", fx.director.id, "director"),
      admin: signed("admin", fx.admin.id, "admin"),
    },
  };
  return world;
}

/*
| Checks shared by the probes. Each returns the problems it found (empty:
| the cell holds).
*/

/** A route about one record: 2xx inside, and outside answered as missing, 404. */
async function byId({ token, method = "GET", route, inside, outside, missing, body }) {
  const problems = [];
  const bodyFor = (id) => (typeof body === "function" ? body(id) : body);
  const inAnswer = await call(token, method, route(inside), bodyFor(inside));
  if (!ok(inAnswer.response.status)) problems.push(`in scope answered ${inAnswer.response.status} ${JSON.stringify(inAnswer.body).slice(0, 160)}`);
  for (const out of [].concat(outside)) {
    const outAnswer = await call(token, method, route(out), bodyFor(out));
    const missAnswer = await call(token, method, route(missing), bodyFor(missing));
    if (outAnswer.response.status !== 404) problems.push(`out of scope answered ${outAnswer.response.status}, not 404`);
    if (missAnswer.response.status !== outAnswer.response.status || JSON.stringify(missAnswer.body) !== JSON.stringify(outAnswer.body)) {
      problems.push(`out of scope (${outAnswer.response.status}) and missing (${missAnswer.response.status}) can be told apart`);
    }
  }
  return problems;
}

/** A list: 2xx, with every row it must show and none it must not. */
async function list({ token, route, rows, shows = [], hides = [] }) {
  const answer = await call(token, "GET", route);
  if (!ok(answer.response.status)) return [`answered ${answer.response.status} ${JSON.stringify(answer.body).slice(0, 160)}`];
  const seen = new Set(rows(answer.body).map((value) => String(value).trim()));
  const problems = [];
  for (const id of shows) if (!seen.has(String(id))) problems.push(`does not show ${id}, which is in scope`);
  for (const id of hides) if (seen.has(String(id))) problems.push(`shows ${id}, which is out of scope`);
  return problems;
}

/** Just 2xx (a write with no id to go outside the scope with). */
async function succeeds({ token, method, route, body }) {
  const answer = await call(token, method, route, body);
  return ok(answer.response.status) ? [] : [`answered ${answer.response.status} ${JSON.stringify(answer.body).slice(0, 160)}`];
}

/*
| The probes: for each role that can sign in, its representative route for
| each cell it is allowed, and how to call it. `request` is the call made
| with another role's token for a "none" cell.
*/
const PROBES = {
  student: {
    "trainee.read": {
      routes: ["GET /api/students/:studentId/profile"],
      request: (w) => ({ method: "GET", path: `/api/students/${enc(w.fx.trainees.it)}/profile` }),
      check: (w, token) =>
        byId({ token, route: (id) => `/api/students/${enc(id)}/profile`, inside: w.fx.trainees.it, outside: w.fx.trainees.cs, missing: MISSING_STUDENT }),
    },
    "trainee.update": {
      routes: ["PUT /api/students/:studentId/profile"],
      request: (w) => ({ method: "PUT", path: `/api/students/${enc(w.fx.trainees.it)}/profile`, body: { name: `${PREFIX}Trainee IT`, email: w.fx.traineeLogins.it.email } }),
      check: (w, token) =>
        byId({
          token,
          method: "PUT",
          route: (id) => `/api/students/${enc(id)}/profile`,
          inside: w.fx.trainees.it,
          outside: w.fx.trainees.cs,
          missing: MISSING_STUDENT,
          body: { name: `${PREFIX}Trainee IT`, email: w.fx.traineeLogins.it.email },
        }),
    },
    "attendance.create": {
      routes: ["POST /api/absences"],
      request: () => ({ method: "POST", path: "/api/absences", body: absenceBody() }),
      check: async (w, token) => {
        const problems = await succeeds({ token, method: "POST", route: "/api/absences", body: absenceBody() });
        await sql(`DELETE FROM absences WHERE student_id = $1 AND reason LIKE 'B-FX%'`, [w.fx.trainees.it]);
        return problems;
      },
    },
    "attendance.read": {
      routes: ["GET /api/attendance/:studentId"],
      request: (w) => ({ method: "GET", path: `/api/attendance/${enc(w.fx.trainees.it)}` }),
      check: (w, token) =>
        byId({ token, route: (id) => `/api/attendance/${enc(id)}`, inside: w.fx.trainees.it, outside: w.fx.trainees.cs, missing: MISSING_STUDENT }),
    },
    "journal.create": {
      routes: ["PUT /api/journals/student/:studentId/:weekStart"],
      request: (w) => ({ method: "PUT", path: `/api/journals/student/${enc(w.fx.trainees.it)}/2026-01-12`, body: journalBody() }),
      check: (w, token) =>
        byId({
          token,
          method: "PUT",
          route: (id) => `/api/journals/student/${enc(id)}/2026-01-12`,
          inside: w.fx.trainees.it,
          outside: w.fx.trainees.cs,
          missing: MISSING_STUDENT,
          body: journalBody(),
        }),
    },
    "journal.read": {
      routes: ["GET /api/journals/student/:studentId"],
      request: (w) => ({ method: "GET", path: `/api/journals/student/${enc(w.fx.trainees.it)}` }),
      check: (w, token) =>
        byId({ token, route: (id) => `/api/journals/student/${enc(id)}`, inside: w.fx.trainees.it, outside: w.fx.trainees.cs, missing: MISSING_STUDENT }),
    },
    "evaluation.read": {
      routes: ["GET /api/final-evaluations/:studentId"],
      request: (w) => ({ method: "GET", path: `/api/final-evaluations/${enc(w.fx.trainees.it)}` }),
      check: (w, token) =>
        byId({ token, route: (id) => `/api/final-evaluations/${enc(id)}`, inside: w.fx.trainees.it, outside: w.fx.trainees.cs, missing: MISSING_STUDENT }),
    },
    "deployment.read": {
      routes: ["GET /api/company/:studentId"],
      request: (w) => ({ method: "GET", path: `/api/company/${enc(w.fx.trainees.it)}` }),
      check: (w, token) =>
        byId({ token, route: (id) => `/api/company/${enc(id)}`, inside: w.fx.trainees.it, outside: w.fx.trainees.cs, missing: MISSING_STUDENT }),
    },
    "company.read": {
      routes: ["GET /api/students/:studentId/geofence"],
      request: (w) => ({ method: "GET", path: `/api/students/${enc(w.fx.trainees.it)}/geofence` }),
      check: (w, token) =>
        byId({ token, route: (id) => `/api/students/${enc(id)}/geofence`, inside: w.fx.trainees.it, outside: w.fx.trainees.cs, missing: MISSING_STUDENT }),
    },
    "supervisorProfile.read": {
      routes: ["GET /api/messages/recipient/:role/:id"],
      request: (w) => ({ method: "GET", path: `/api/messages/recipient/supervisor/${enc(w.fx.supervisors.a1.id)}` }),
      check: (w, token) =>
        byId({
          token,
          route: (id) => `/api/messages/recipient/supervisor/${enc(id)}`,
          inside: w.fx.supervisors.a1.id,
          outside: w.fx.supervisors.b1.id,
          missing: MISSING_SUPERVISOR,
        }),
    },
    "announcement.read": {
      routes: ["GET /api/announcements"],
      request: () => ({ method: "GET", path: "/api/announcements" }),
      check: (w, token) => succeeds({ token, method: "GET", route: "/api/announcements" }),
    },
    "announcement.send": {
      routes: ["POST /api/messages"],
      request: (w) => ({ method: "POST", path: "/api/messages", body: messageTo("supervisor", w.fx.supervisors.a1.id) }),
      check: (w, token) =>
        byId({
          token,
          method: "POST",
          route: () => "/api/messages",
          inside: w.fx.supervisors.a1.id,
          outside: w.fx.supervisors.b1.id,
          missing: MISSING_SUPERVISOR,
          body: (id) => messageTo("supervisor", id),
        }),
    },
  },

  supervisor: {
    "trainee.read": {
      routes: ["GET /api/student/:studentId", "GET /api/messages/recipient/:role/:id"],
      request: (w) => ({ method: "GET", path: `/api/student/${enc(w.fx.trainees.it)}` }),
      check: async (w, token) => [
        ...(await byId({ token, route: (id) => `/api/student/${enc(id)}`, inside: w.fx.trainees.it, outside: w.fx.trainees.cs, missing: MISSING_STUDENT })),
        ...(await byId({
          token,
          route: (id) => `/api/messages/recipient/student/${enc(id)}`,
          inside: w.fx.trainees.it,
          outside: w.fx.trainees.cs,
          missing: MISSING_STUDENT,
        })).map((problem) => `recipient lookup: ${problem}`),
      ],
    },
    "attendance.read": {
      routes: ["GET /api/time-record/:studentId/header"],
      request: (w) => ({ method: "GET", path: `/api/time-record/${enc(w.fx.trainees.it)}/header` }),
      check: (w, token) =>
        byId({ token, route: (id) => `/api/time-record/${enc(id)}/header`, inside: w.fx.trainees.it, outside: w.fx.trainees.cs, missing: MISSING_STUDENT }),
    },
    "attendance.approve": {
      routes: ["PATCH /api/attendance/:id/status"],
      request: (w) => ({ method: "PATCH", path: `/api/attendance/${w.fx.records.it.attendanceId}/status`, body: { status: "Verified" } }),
      check: (w, token) =>
        byId({
          token,
          method: "PATCH",
          route: (id) => `/api/attendance/${id}/status`,
          inside: w.fx.records.it.attendanceId,
          outside: w.fx.records.cs.attendanceId,
          missing: MISSING_RECORD,
          body: { status: "Verified" },
        }),
    },
    "journal.read": {
      routes: ["GET /api/students/:studentId/daily-reports"],
      request: (w) => ({ method: "GET", path: `/api/students/${enc(w.fx.trainees.it)}/daily-reports` }),
      check: (w, token) =>
        byId({ token, route: (id) => `/api/students/${enc(id)}/daily-reports`, inside: w.fx.trainees.it, outside: w.fx.trainees.cs, missing: MISSING_STUDENT }),
    },
    "journal.update": {
      routes: ["PATCH /api/journals/:id/review"],
      request: (w) => ({ method: "PATCH", path: `/api/journals/${w.fx.records.it.journalId}/review`, body: { status: "Reviewed", notes: "B-FX noted." } }),
      check: (w, token) =>
        byId({
          token,
          method: "PATCH",
          route: (id) => `/api/journals/${id}/review`,
          inside: w.fx.records.it.journalId,
          outside: w.fx.records.cs.journalId,
          missing: MISSING_RECORD,
          body: { status: "Reviewed", notes: "B-FX noted." },
        }),
    },
    "evaluation.read": {
      routes: ["GET /api/final-evaluations/:studentId"],
      request: (w) => ({ method: "GET", path: `/api/final-evaluations/${enc(w.fx.trainees.it)}` }),
      check: (w, token) =>
        byId({ token, route: (id) => `/api/final-evaluations/${enc(id)}`, inside: w.fx.trainees.it, outside: w.fx.trainees.cs, missing: MISSING_STUDENT }),
    },
    "evaluation.create": {
      routes: ["PUT /api/final-evaluations/:studentId"],
      request: (w) => ({ method: "PUT", path: `/api/final-evaluations/${enc(w.fx.trainees.it)}`, body: {} }),
      check: async (w, token) => {
        const body = await finalEvaluationBody(token);
        const problems = await byId({
          token,
          method: "PUT",
          route: (id) => `/api/final-evaluations/${enc(id)}`,
          inside: w.fx.trainees.it,
          outside: w.fx.trainees.cs,
          missing: MISSING_STUDENT,
          body,
        });
        await sql(`DELETE FROM final_evaluations WHERE student_id = ANY($1)`, [[w.fx.trainees.it, w.fx.trainees.cs]]);
        return problems;
      },
    },
    "deployment.read": {
      routes: ["GET /api/supervisor/:supervisorId/interns"],
      request: (w) => ({ method: "GET", path: `/api/supervisor/${enc(w.fx.supervisors.a1.id)}/interns` }),
      check: async (w, token) => [
        ...(await list({
          token,
          route: `/api/supervisor/${enc(w.fx.supervisors.a1.id)}/interns`,
          rows: (body) => (body.interns ?? body.students ?? []).map((row) => row.student_id),
          shows: [w.fx.trainees.it],
          hides: [w.fx.trainees.cs],
        })),
        ...(await byId({
          token,
          route: (id) => `/api/supervisor/${enc(id)}/interns`,
          inside: w.fx.supervisors.a1.id,
          outside: w.fx.supervisors.b1.id,
          missing: MISSING_SUPERVISOR,
        })),
      ],
    },
    "supervisorProfile.read": {
      routes: ["GET /api/supervisors/:supervisorId/profile"],
      request: (w) => ({ method: "GET", path: `/api/supervisors/${enc(w.fx.supervisors.a1.id)}/profile` }),
      check: (w, token) =>
        byId({
          token,
          route: (id) => `/api/supervisors/${enc(id)}/profile`,
          inside: w.fx.supervisors.a1.id,
          outside: w.fx.supervisors.b1.id,
          missing: MISSING_SUPERVISOR,
        }),
    },
    "supervisorProfile.update": {
      routes: ["PUT /api/supervisors/:supervisorId/profile"],
      request: (w) => ({
        method: "PUT",
        path: `/api/supervisors/${enc(w.fx.supervisors.a1.id)}/profile`,
        body: { name: `${PREFIX}${w.fx.supervisors.a1.id}`, email: w.fx.supervisors.a1.email },
      }),
      check: (w, token) =>
        byId({
          token,
          method: "PUT",
          route: (id) => `/api/supervisors/${enc(id)}/profile`,
          inside: w.fx.supervisors.a1.id,
          outside: w.fx.supervisors.b1.id,
          missing: MISSING_SUPERVISOR,
          body: { name: `${PREFIX}${w.fx.supervisors.a1.id}`, email: w.fx.supervisors.a1.email },
        }),
    },
    "announcement.read": {
      routes: ["GET /api/announcements"],
      request: () => ({ method: "GET", path: "/api/announcements" }),
      check: (w, token) => succeeds({ token, method: "GET", route: "/api/announcements" }),
    },
    "announcement.send": {
      routes: ["POST /api/messages"],
      request: (w) => ({ method: "POST", path: "/api/messages", body: messageTo("student", w.fx.trainees.it) }),
      check: (w, token) =>
        byId({
          token,
          method: "POST",
          route: () => "/api/messages",
          inside: w.fx.trainees.it,
          outside: w.fx.trainees.cs,
          missing: MISSING_STUDENT,
          body: (id) => messageTo("student", id),
        }),
    },
  },

  coordinator: {
    "trainee.read": {
      routes: ["GET /api/coordinator/students", "GET /api/coordinator/students/:studentId/overview", "GET /api/messages/recipient/:role/:id"],
      request: (w) => ({ method: "GET", path: `/api/coordinator/students/${enc(w.fx.trainees.it)}/overview` }),
      check: async (w, token) => [
        ...(await list({
          token,
          route: `/api/coordinator/students?q=${PREFIX}S-`,
          rows: (body) => body.students.map((row) => row.student_id),
          shows: [w.fx.trainees.it],
          hides: [w.fx.trainees.cs, w.fx.trainees.ab],
        })),
        ...(await byId({
          token,
          route: (id) => `/api/coordinator/students/${enc(id)}/overview`,
          inside: w.fx.trainees.it,
          outside: w.fx.trainees.cs,
          missing: MISSING_STUDENT,
        })),
        ...(await byId({
          token,
          route: (id) => `/api/messages/recipient/student/${enc(id)}`,
          inside: w.fx.trainees.it,
          outside: w.fx.trainees.cs,
          missing: MISSING_STUDENT,
        })).map((problem) => `recipient lookup: ${problem}`),
      ],
    },
    "trainee.update": {
      routes: ["PUT /api/coordinator/students/:studentId"],
      request: (w) => ({ method: "PUT", path: `/api/coordinator/students/${enc(w.fx.trainees.it)}`, body: { name: `${PREFIX}Trainee IT` } }),
      check: (w, token) =>
        byId({
          token,
          method: "PUT",
          route: (id) => `/api/coordinator/students/${enc(id)}`,
          inside: w.fx.trainees.it,
          outside: w.fx.trainees.cs,
          missing: MISSING_STUDENT,
          body: (id) => ({ name: id === w.fx.trainees.cs ? `${PREFIX}Trainee CS` : `${PREFIX}Trainee IT` }),
        }),
    },
    "attendance.read": {
      routes: ["GET /api/time-record/:studentId/header"],
      request: (w) => ({ method: "GET", path: `/api/time-record/${enc(w.fx.trainees.it)}/header` }),
      check: (w, token) =>
        byId({ token, route: (id) => `/api/time-record/${enc(id)}/header`, inside: w.fx.trainees.it, outside: w.fx.trainees.cs, missing: MISSING_STUDENT }),
    },
    "attendance.update": {
      routes: ["PATCH /api/attendance/:id/status"],
      request: (w) => ({ method: "PATCH", path: `/api/attendance/${w.fx.records.it.attendanceId}/status`, body: { status: "Verified" } }),
      check: (w, token) =>
        byId({
          token,
          method: "PATCH",
          route: (id) => `/api/attendance/${id}/status`,
          inside: w.fx.records.it.attendanceId,
          outside: w.fx.records.cs.attendanceId,
          missing: MISSING_RECORD,
          body: { status: "Verified" },
        }),
    },
    "journal.read": {
      routes: ["GET /api/students/:studentId/daily-reports"],
      request: (w) => ({ method: "GET", path: `/api/students/${enc(w.fx.trainees.it)}/daily-reports` }),
      check: (w, token) =>
        byId({ token, route: (id) => `/api/students/${enc(id)}/daily-reports`, inside: w.fx.trainees.it, outside: w.fx.trainees.cs, missing: MISSING_STUDENT }),
    },
    "evaluation.read": {
      routes: ["GET /api/final-evaluations/:studentId"],
      request: (w) => ({ method: "GET", path: `/api/final-evaluations/${enc(w.fx.trainees.it)}` }),
      check: (w, token) =>
        byId({ token, route: (id) => `/api/final-evaluations/${enc(id)}`, inside: w.fx.trainees.it, outside: w.fx.trainees.cs, missing: MISSING_STUDENT }),
    },
    "deployment.read": {
      routes: ["GET /api/coordinator/clearance"],
      request: () => ({ method: "GET", path: `/api/coordinator/clearance?q=${PREFIX}S-` }),
      check: (w, token) =>
        list({
          token,
          route: `/api/coordinator/clearance?q=${PREFIX}S-`,
          rows: (body) => body.students.map((row) => row.student_id),
          shows: [w.fx.trainees.it],
          hides: [w.fx.trainees.cs, w.fx.trainees.ab],
        }),
    },
    "deployment.create": {
      routes: ["POST /api/coordinator/students/:studentId/assign-company"],
      request: (w) => ({ method: "POST", path: `/api/coordinator/students/${enc(w.fx.trainees.it)}/assign-company`, body: { company_id: w.fx.companies.a.id } }),
      check: async (w, token) => {
        const problems = await byId({
          token,
          method: "POST",
          route: (id) => `/api/coordinator/students/${enc(id)}/assign-company`,
          inside: w.fx.trainees.it,
          outside: w.fx.trainees.cs,
          missing: MISSING_STUDENT,
          body: (id) => ({ company_id: id === w.fx.trainees.cs ? w.fx.companies.b.id : w.fx.companies.a.id }),
        });
        await buildOrgFixture();
        return problems;
      },
    },
    "deployment.update": {
      routes: ["POST /api/coordinator/supervisors/:supervisorId/reassign"],
      request: (w) => ({ method: "POST", path: `/api/coordinator/supervisors/${enc(w.fx.supervisors.a1.id)}/reassign`, body: { to: w.fx.supervisors.a2.id } }),
      check: async (w, token) => {
        try {
          return await byId({
            token,
            method: "POST",
            route: (id) => `/api/coordinator/supervisors/${enc(id)}/reassign`,
            inside: w.fx.supervisors.a1.id,
            outside: w.fx.supervisors.b1.id,
            missing: MISSING_SUPERVISOR,
            body: (id) => ({ to: id === w.fx.supervisors.b1.id ? w.fx.supervisors.b2.id : w.fx.supervisors.a2.id }),
          });
        } finally {
          await buildOrgFixture(); // the interns back with their supervisors
        }
      },
    },
    "company.read": {
      routes: ["GET /api/coordinator/company-records", "GET /api/coordinator/companies", "GET /api/coordinator/company-records/:id/page"],
      request: () => ({ method: "GET", path: "/api/coordinator/company-records" }),
      check: async (w, token) => [
        ...(await list({
          token,
          route: "/api/coordinator/company-records",
          rows: (body) => (body.companies ?? body.records ?? []).map((row) => row.id),
          shows: [w.fx.companies.a.id],
          hides: [w.lnCompany.id],
        })).map((problem) => `company-records: ${problem}`),
        ...(await list({
          token,
          route: "/api/coordinator/companies",
          rows: (body) => (body.companies ?? []).map((row) => (typeof row === "string" ? row : row.name)),
          shows: [w.fx.companies.a.name],
          hides: [w.lnCompany.name],
        })).map((problem) => `companies: ${problem}`),
        ...(await byId({
          token,
          route: (id) => `/api/coordinator/company-records/${id}/page`,
          inside: w.fx.companies.a.id,
          outside: w.lnCompany.id,
          missing: MISSING_RECORD,
        })).map((problem) => `company page: ${problem}`),
      ],
    },
    "company.create": {
      routes: ["POST /api/coordinator/company-records"],
      request: () => ({ method: "POST", path: "/api/coordinator/company-records", body: { name: `${PREFIX}Made Company` } }),
      check: async (w, token) => {
        const name = `${PREFIX}Made Company ${Date.now().toString(36)}`;
        const problems = await succeeds({ token, method: "POST", route: "/api/coordinator/company-records", body: { name, address: "B-FX Road" } });
        await sql(`DELETE FROM companies WHERE name = $1`, [name]);
        return problems;
      },
    },
    "company.update": {
      routes: ["POST /api/coordinator/company-records/:id/screenings"],
      request: (w) => ({ method: "POST", path: `/api/coordinator/company-records/${w.fx.companies.a.id}/screenings`, body: screeningBody() }),
      check: async (w, token) => {
        try {
          return await byId({
            token,
            method: "POST",
            route: (id) => `/api/coordinator/company-records/${id}/screenings`,
            inside: w.fx.companies.a.id,
            outside: w.lnCompany.id,
            missing: MISSING_RECORD,
            body: screeningBody(),
          });
        } finally {
          await sql(`DELETE FROM company_screenings WHERE company_id = ANY($1) AND notes LIKE 'B-FX%'`, [[w.fx.companies.a.id, w.lnCompany.id]]);
        }
      },
    },
    "supervisorProfile.read": {
      routes: ["GET /api/coordinator/supervisors", "GET /api/coordinator/supervisors/:supervisorId/page"],
      request: () => ({ method: "GET", path: "/api/coordinator/supervisors" }),
      check: async (w, token) => [
        ...(await list({
          token,
          route: "/api/coordinator/supervisors",
          rows: (body) => (body.supervisors ?? []).map((row) => row.supervisor_id),
          shows: [w.fx.supervisors.a1.id],
          hides: [w.lnSupervisor],
        })).map((problem) => `list: ${problem}`),
        ...(await byId({
          token,
          route: (id) => `/api/coordinator/supervisors/${enc(id)}/page`,
          inside: w.fx.supervisors.a1.id,
          outside: w.lnSupervisor,
          missing: MISSING_SUPERVISOR,
        })).map((problem) => `page: ${problem}`),
      ],
    },
    "supervisorProfile.verify": {
      routes: ["PATCH /api/coordinator/supervisors/:supervisorId/status"],
      request: (w) => ({ method: "PATCH", path: `/api/coordinator/supervisors/${enc(w.fx.supervisors.a1.id)}/status`, body: { is_active: true } }),
      check: (w, token) =>
        byId({
          token,
          method: "PATCH",
          route: (id) => `/api/coordinator/supervisors/${enc(id)}/status`,
          inside: w.fx.supervisors.a1.id,
          outside: w.lnSupervisor,
          missing: MISSING_SUPERVISOR,
          // Active stays active: if the hole is open, nothing changes.
          body: { is_active: true },
        }),
    },
    "announcement.read": {
      routes: ["GET /api/coordinator/announcements"],
      request: () => ({ method: "GET", path: "/api/coordinator/announcements" }),
      check: (w, token) => succeeds({ token, method: "GET", route: "/api/coordinator/announcements" }),
    },
    "announcement.send": {
      routes: ["POST /api/coordinator/announcements"],
      request: (w) => ({ method: "POST", path: "/api/coordinator/announcements", body: announcementTo(w.fx.companies.a.name) }),
      check: async (w, token) => {
        const problems = [];
        try {
          // In scope: company A's trainee (S-IT) only.
          const inside = await call(token, "POST", "/api/coordinator/announcements", announcementTo(w.fx.companies.a.name));
          if (!ok(inside.response.status)) problems.push(`in scope answered ${inside.response.status}`);
          else if (inside.body.announcement?.recipients !== 1) problems.push(`in scope reached ${inside.body.announcement?.recipients} people, not 1`);
          // Company B has only S-CS, outside the grant: nobody to send it to.
          const outside = await call(token, "POST", "/api/coordinator/announcements", announcementTo(w.fx.companies.b.name));
          if (ok(outside.response.status)) problems.push(`out of scope reached ${outside.body.announcement?.recipients} people outside the grant`);
          return problems;
        } finally {
          await sql(`DELETE FROM announcements WHERE title = 'B-FX matrix announcement'`);
        }
      },
    },
    "audit.read": {
      routes: ["GET /api/coordinator/audit"],
      request: () => ({ method: "GET", path: "/api/coordinator/audit" }),
      check: (w, token) => succeeds({ token, method: "GET", route: "/api/coordinator/audit" }),
    },
    "account.create": {
      routes: ["POST /api/coordinator/students"],
      request: () => ({ method: "POST", path: "/api/coordinator/students", body: {} }),
      check: async (w, token) => {
        const id = `${PREFIX}NEW-${Date.now().toString(36)}`.toUpperCase();
        try {
          return await succeeds({
            token,
            method: "POST",
            route: "/api/coordinator/students",
            body: { student_id: id, email: `${id.toLowerCase()}@internet.test`, password: "StartingPass123!", name: `${PREFIX}Made Trainee`, program: "BSIT" },
          });
        } finally {
          await sql(`DELETE FROM students WHERE student_id = $1`, [id]);
        }
      },
    },
  },
};

/*
| Routes only the Director or the administrator use: probed for every other
| role's "none" cell (the administrator's own cells are at the resolver).
*/
const OTHER_PROBES = [
  { routes: ["POST /api/admin/accounts"], request: () => ({ method: "POST", path: "/api/admin/accounts", body: {} }) },
  { routes: ["GET /api/admin/accounts"], request: () => ({ method: "GET", path: "/api/admin/accounts" }) },
  { routes: ["POST /api/admin/accounts/:role/:id"], request: (w) => ({ method: "POST", path: `/api/admin/accounts/supervisor/${enc(w.fx.supervisors.a1.id)}`, body: {} }) },
  { routes: ["PUT /api/admin/notice"], request: () => ({ method: "PUT", path: "/api/admin/notice", body: {} }) },
];

function absenceBody() {
  // Ten days ahead in the Philippines: inside the 30-day window, never a logged day.
  const day = new Date(Date.now() + 8 * 3600e3 + 10 * 86400e3).toISOString().slice(0, 10);
  return { date: day, reason: "B-FX matrix absence", part: "day" };
}

function journalBody() {
  const words = "B-FX matrix weekly report, written out at length so it passes the minimum length of an entry.";
  return { activities: words, learnings: words, challenges: words, solutions: words };
}

function messageTo(role, id) {
  return { to_role: role, to_id: id, subject: "B-FX matrix", body: "B-FX matrix message." };
}

function announcementTo(company) {
  return { title: "B-FX matrix announcement", message: "B-FX matrix announcement.", audience: "students", company };
}

function screeningBody() {
  return {
    screened_on: "2026-01-05",
    standing: 4,
    work_environment: 4,
    space_capacity: 4,
    safety: 4,
    decision: "pass",
    notes: "B-FX matrix screening",
  };
}

/** A complete FM-13 for the form in use (GET /api/evaluation-form). */
async function finalEvaluationBody(token) {
  const { body } = await call(token, "GET", "/api/evaluation-form");
  const form = body.form;
  if (!form) return {};
  const ratings = Object.fromEntries(form.criteria.map((criterion) => [criterion.key, 1]));
  return { form_id: form.id, ratings, remarks: "B-FX matrix remarks for the trainee.", outcome: {} };
}

/*
| The cells: every role x every (resource, action) that some rule names.
*/
const actionsOf = new Map();
for (const rule of RULES) {
  if (!actionsOf.has(rule.resource)) actionsOf.set(rule.resource, new Set());
  actionsOf.get(rule.resource).add(rule.action);
}
const CELLS = [];
for (const role of ROLES) {
  for (const [resource, actions] of actionsOf) {
    for (const action of actions) CELLS.push({ role, resource, action, key: `${role} ${resource}.${action}` });
  }
}

/** The probes that answer for (resource, action) when `role` calls them: another role's, refused to this one. */
function noneProbes(role, resource, action) {
  const found = [];
  for (const [owner, cells] of Object.entries(PROBES)) {
    if (owner === role) continue;
    for (const [cell, probe] of Object.entries(cells)) {
      if (cell !== `${resource}.${action}`) continue;
      // Only a route whose meaning for this role is the same cell: a shared
      // route may be another cell for it (PATCH status: the supervisor's
      // approve is the coordinator's override).
      const route = probe.routes[0];
      const meant = permissionFor(route, role);
      if (meant && meant.resource === resource && meant.action === action) found.push(probe);
    }
  }
  for (const probe of OTHER_PROBES) {
    const meant = ROUTE_PERMISSIONS[probe.routes[0]];
    if (meant && meant.resource === resource && meant.action === action) found.push(probe);
  }
  return found;
}

/** The problems with one cell; empty when it holds. */
async function checkCell(cell) {
  const w = await setup();
  const allowed = can(cell.role, cell.resource, cell.action);
  const name = `${cell.resource}.${cell.action}`;

  if (cell.role === "instructor") return []; // can() only: role not sign-in capable until Task 6 (see the RULES test)

  if (allowed !== "none" && (cell.role === "director" || cell.role === "admin")) {
    // At the resolver: the inactive fixture account's grant.
    const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
    await db.connect();
    try {
      const account = cell.role === "director" ? w.fx.director : w.fx.admin;
      const scope = await resolveScope(db, { role: cell.role, id: account.id });
      const clause = traineeScopeSql(scope, "s", 0).sql;
      if (allowed !== "system") return [`scope ${allowed}, not system`];
      if (cell.role === "director" && clause !== "TRUE") return [`director grant resolves to ${clause}, not every trainee`];
      if (cell.role === "admin" && clause !== "FALSE") return [`administrator resolves to ${clause}: it must see no trainee`];
      return [];
    } finally {
      await db.end();
    }
  }

  if (allowed !== "none") {
    if (NO_ROUTE_YET[cell.key]) return [];
    const probe = PROBES[cell.role]?.[name];
    if (!probe) return [`no representative route for an allowed cell`];
    const problems = [];
    for (const route of probe.routes) {
      const meant = permissionFor(route, cell.role);
      if (!meant) problems.push(`${route} is not in ROUTE_PERMISSIONS`);
      else if (meant.resource !== cell.resource || meant.action !== cell.action) {
        problems.push(`${route} is ${meant.resource}.${meant.action} for ${cell.role} in ROUTE_PERMISSIONS`);
      }
    }
    await buildOrgFixture(); // records back to "waiting", interns back with their supervisors
    return [...problems, ...(await probe.check(w, w.tokens[cell.role]))];
  }

  // none: every route for this resource and action refuses the role.
  const problems = [];
  for (const probe of noneProbes(cell.role, cell.resource, cell.action)) {
    const request = probe.request(w);
    const answer = await call(w.tokens[cell.role], request.method, request.path, request.body);
    const refusedAtGate = answer.response.status === 403 && answer.body.code !== "SESSION_INVALID";
    if (!refusedAtGate) problems.push(`${probe.routes[0]} answered ${answer.response.status} ${JSON.stringify(answer.body).slice(0, 120)}, not 403`);
  }
  return problems;
}

/*
| The table itself.
*/

test("RULES is the design's matrix (B §5), and can() reads it", () => {
  const cell = (role, resource, action) => can(role, resource, action);
  // A sample of each row, both ways.
  assert.equal(cell("student", "trainee", "read"), "own");
  assert.equal(cell("supervisor", "attendance", "approve"), "supervised");
  assert.equal(cell("instructor", "journal", "approve"), "section");
  assert.equal(cell("coordinator", "deployment", "update"), "grant");
  assert.equal(cell("director", "template", "approve"), "system");
  assert.equal(cell("admin", "trainee", "read"), "none");
  assert.equal(cell("admin", "attendance", "read"), "none");
  assert.equal(cell("admin", "account", "update"), "system");
  assert.equal(cell("coordinator", "template", "approve"), "none");
  assert.equal(cell("student", "audit", "read"), "none");
  assert.equal(cell("coordinator", "account", "create"), "grant");
  // The Instructor's rows: their API cells come with Task 6, when the role can sign in.
  for (const resource of ["trainee", "attendance", "journal", "evaluation", "deployment", "company", "supervisorProfile"]) {
    assert.equal(cell("instructor", resource, "read"), "section", resource);
  }
  assert.equal(cell("instructor", "announcement", "send"), "section");
  // One rule per (role, resource, action).
  const keys = RULES.map((rule) => `${rule.role} ${rule.resource}.${rule.action}`);
  assert.equal(new Set(keys).size, keys.length, "a rule repeated");
  // NO_ROUTE_YET names allowed cells only.
  for (const key of Object.keys(NO_ROUTE_YET)) {
    const [role, rest] = key.split(" ");
    const [resource, action] = rest.split(".");
    assert.notEqual(can(role, resource, action), "none", key);
  }
});

test("every ROUTE_PERMISSIONS key is a registered route", () => {
  const { registeredRoutes } = require("../src/scripts/check-route-tests.ts");
  const src = path.join(__dirname, "..", "src");
  const files = [path.join(src, "server.ts"), ...fs.readdirSync(path.join(src, "routes")).map((name) => path.join(src, "routes", name))];
  const registered = new Set(registeredRoutes(files).map((route) => `${route.method} ${route.path}`));
  for (const key of Object.keys(ROUTE_PERMISSIONS)) assert.ok(registered.has(key), `${key} is not a route`);
});

test("requirePermission refuses a role the matrix gives nothing, 403", async () => {
  const run = (auth, resource, action) =>
    new Promise((resolve) => requirePermission(resource, action)({ auth }, {}, (error) => resolve(error)));
  assert.equal(await run({ role: "student", id: "x" }, "trainee", "read"), undefined);
  const refused = await run({ role: "admin", id: "x" }, "trainee", "read");
  assert.equal(refused?.status, 403);
  assert.equal(refused?.expose, true);
  // A faculty account acting as an instructor is an instructor here.
  assert.equal(await run({ role: "coordinator", id: "x", activeRole: "instructor" }, "journal", "approve"), undefined);
  assert.equal((await run({ role: "coordinator", id: "x", activeRole: "instructor" }, "deployment", "create"))?.status, 403);
  assert.equal((await run(undefined, "trainee", "read"))?.status, 403);
});

test("docs/launch/02-design/permission-matrix.md is what permissions.ts says (npm run docs:permissions)", () => {
  const file = path.join(__dirname, "..", "..", "docs", "launch", "02-design", "permission-matrix.md");
  assert.equal(fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n"), permissionMatrixMarkdown());
});

/*
| One test per cell.
*/
const failing = new Set();

for (const cell of CELLS) {
  test(`cell ${cell.key} (${can(cell.role, cell.resource, cell.action)})`, async (t) => {
    const allowed = can(cell.role, cell.resource, cell.action);
    if (cell.role === "instructor") t.diagnostic("can() only: role not sign-in capable until Task 6");
    else if (allowed !== "none" && NO_ROUTE_YET[cell.key]) t.diagnostic(`can() only: ${NO_ROUTE_YET[cell.key]}`);
    else if (allowed === "none" && noneProbes(cell.role, cell.resource, cell.action).length === 0) {
      t.diagnostic("no route does this (in this role's meaning) yet: nothing to refuse");
    }
    const problems = await checkCell(cell);
    if (problems.length > 0) failing.add(cell.key);
    if (KNOWN_GAPS[cell.key]) {
      assert.ok(problems.length > 0, `${cell.key} holds now: take it out of KNOWN_GAPS`);
      return;
    }
    assert.deepEqual(problems, [], cell.key);
  });
}

test("the failing cells are exactly KNOWN_GAPS", () => {
  assert.deepEqual([...failing].sort(), Object.keys(KNOWN_GAPS).sort());
});
