// Plan B Task 3: the permission matrix as data (src/auth/permissions.ts),
// one test per cell.
//
// Every cell of the matrix (role x resource x action, design B §5) is walked:
//
//   allowed  the role's representative route answers 2xx, with only rows
//            inside the role's scope; an id outside the scope answers 404,
//            exactly as an id that does not exist (nothing to tell apart);
//            a trainee's or supervisor's own-record route may answer 403
//            instead, when a missing id gets the identical status and body;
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
// - the Instructor signs in (a faculty account acting as one, Task 6): fixture
//   INSTR, who teaches the AC BSIT section, so sees S-IT and not S-CS or S-AB.
// - cells whose routes do not exist yet (NO_ROUTE_YET, with the reason).
//
// KNOWN_GAPS are the cells that fail today: none since Task 4 closed the
// scope holes. The last test asserts the failing cells are exactly these, so
// a new hole and a silently fixed one both fail.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { Client } = require("pg");
const jwt = require("jsonwebtoken");
const { jsonRequest, login, authHeaders } = require("./helpers.cjs");
const { buildOrgFixture, buildInstructorFixture, PREFIX } = require("./fixtures/org.cjs");

require("tsx/cjs");
const permissions = require("../src/auth/permissions.ts");
const { resolveScope, traineeScopeSql } = require("../src/auth/scope.ts");
const { RULES, can, ROUTE_PERMISSIONS, permissionFor, ROLES, requirePermission, permissionMatrixMarkdown } = permissions;

/*
 * Ruled (B Task 3 amendment): a trainee's or supervisor's own-record route
 * may refuse another person's id with 403, provided an id that does not
 * exist gets exactly the same status and body. Staff routes (grant scope)
 * still answer 404. See byId.
 */

/**
 * The cells that fail, each with why. Task 4 closed the twelve scope holes
 * Task 3 found (messages, attendance status, reassign, companies,
 * supervisors, announcements; idor.test.cjs has a focused test for each):
 * none is left. A cell that fails now is a regression, and the last test
 * says which.
 */
const KNOWN_GAPS = {};

/** Cells whose route is not built yet: checked with can() only. */
const NO_ROUTE_YET = {
  "student template.read": "form templates arrive with Plan A (/api/templates)",
  "supervisor template.read": "form templates arrive with Plan A (/api/templates)",
  "coordinator template.read": "form templates arrive with Plan A (/api/templates)",
  "coordinator template.acknowledge": "form templates arrive with Plan A (/api/templates/:code/versions/:v/acknowledge)",
  "instructor template.read": "form templates arrive with Plan A (/api/templates)",
  "instructor template.acknowledge": "Plan A Task 6: probed in templates-notify.test.cjs, on a database with templates (/api/templates/:code/versions/:v/acknowledge)",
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
| The world the probes act in: the fixture (its Lingayen company and
| supervisor are the "outside the grant" ones; the probes never touch the
| seed's people, which api.test.cjs works on), and one token per role.
*/
let world;
async function setup() {
  if (world) return world;
  const fx = await buildInstructorFixture();
  const student = await login("student", fx.traineeLogins.it.email, fx.traineeLogins.it.password);
  const supervisor = await login("supervisor", fx.supervisors.a1.email, fx.supervisors.a1.password);
  const coordinator = await login("coordinator", fx.coordinators.program.email, fx.coordinators.program.password);
  const instructor = await login("coordinator", fx.instructors.instr.email, fx.instructors.instr.password);
  // Signed, never signed in: only the role gate is under test for these two.
  const signed = (role, id, accountKind) =>
    jwt.sign({ role, id, authVersion: 0, activeRole: role, accountKind }, process.env.JWT_SECRET, { expiresIn: "1h" });
  world = {
    fx,
    // Outside every AC grant, and the fixture's own: nothing api.test.cjs uses.
    lnCompany: fx.companies.ln,
    lnSupervisor: fx.supervisors.ln.id,
    tokens: {
      student: student.token,
      supervisor: supervisor.token,
      coordinator: coordinator.token,
      instructor: instructor.token,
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

/** The roles whose own-record routes may refuse another person's id with 403 (ruled). */
const OWN_RECORD_ROLES = new Set(["student", "supervisor"]);
const roleOf = (token) => Object.keys(world.tokens).find((role) => world.tokens[role] === token);

/**
 * A route about one record: 2xx inside, and outside answered exactly as a
 * missing id (status and body). Staff: 404. A trainee or supervisor: 404, or
 * 403 when the missing id gets the identical 403.
 */
async function byId({ token, method = "GET", route, inside, outside, missing, body }) {
  const refusals = OWN_RECORD_ROLES.has(roleOf(token)) ? [403, 404] : [404];
  const problems = [];
  const bodyFor = (id) => (typeof body === "function" ? body(id) : body);
  const inAnswer = await call(token, method, route(inside), bodyFor(inside));
  if (!ok(inAnswer.response.status)) problems.push(`in scope answered ${inAnswer.response.status} ${JSON.stringify(inAnswer.body).slice(0, 160)}`);
  for (const out of [].concat(outside)) {
    const outAnswer = await call(token, method, route(out), bodyFor(out));
    const missAnswer = await call(token, method, route(missing), bodyFor(missing));
    if (!refusals.includes(outAnswer.response.status)) problems.push(`out of scope answered ${outAnswer.response.status}, not ${refusals.join(" or ")}`);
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
    "evaluation.create": {
      routes: ["POST /api/evaluations"],
      request: (w) => ({ method: "POST", path: "/api/evaluations", body: ratingBody(w.fx.trainees.it) }),
      check: async (w, token) => {
        const problems = await byId({
          token,
          method: "POST",
          route: () => "/api/evaluations",
          inside: w.fx.trainees.it,
          outside: w.fx.trainees.cs,
          missing: MISSING_STUDENT,
          body: ratingBody,
        });
        await sql(`DELETE FROM evaluations WHERE comments = 'B-FX matrix rating'`);
        return problems;
      },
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
      reset: true,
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
      reset: true,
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
      routes: ["POST /api/evaluations"],
      request: (w) => ({ method: "POST", path: "/api/evaluations", body: ratingBody(w.fx.trainees.it) }),
      check: async (w, token) => {
        const problems = await byId({
          token,
          method: "POST",
          route: () => "/api/evaluations",
          inside: w.fx.trainees.it,
          outside: w.fx.trainees.cs,
          missing: MISSING_STUDENT,
          body: ratingBody,
        });
        await sql(`DELETE FROM evaluations WHERE comments = 'B-FX matrix rating'`);
        return problems;
      },
    },
    "evaluation.sign": {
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

  instructor: {
    "trainee.read": {
      routes: ["GET /api/instructor/home", "GET /api/instructor/trainees", "GET /api/instructor/trainees/:studentId"],
      request: () => ({ method: "GET", path: "/api/instructor/trainees" }),
      check: async (w, token) => [
        ...(await list({
          token,
          route: "/api/instructor/trainees",
          rows: (body) => body.trainees.map((row) => row.student_id),
          shows: [w.fx.trainees.it],
          hides: [w.fx.trainees.cs, w.fx.trainees.ab, w.fx.noSection],
        })),
        ...(await byId({
          token,
          route: (id) => `/api/instructor/trainees/${enc(id)}`,
          inside: w.fx.trainees.it,
          outside: [w.fx.trainees.cs, w.fx.noSection],
          missing: MISSING_STUDENT,
        })),
        ...(await succeeds({ token, method: "GET", route: "/api/instructor/home" })).map((problem) => `home: ${problem}`),
      ],
    },
    "attendance.read": {
      routes: ["GET /api/instructor/trainees/:studentId/attendance"],
      request: (w) => ({ method: "GET", path: `/api/instructor/trainees/${enc(w.fx.trainees.it)}/attendance` }),
      check: (w, token) =>
        byId({ token, route: (id) => `/api/instructor/trainees/${enc(id)}/attendance`, inside: w.fx.trainees.it, outside: w.fx.trainees.cs, missing: MISSING_STUDENT }),
    },
    "journal.read": {
      routes: ["GET /api/instructor/trainees/:studentId/journals"],
      request: (w) => ({ method: "GET", path: `/api/instructor/trainees/${enc(w.fx.trainees.it)}/journals` }),
      check: (w, token) =>
        byId({ token, route: (id) => `/api/instructor/trainees/${enc(id)}/journals`, inside: w.fx.trainees.it, outside: w.fx.trainees.cs, missing: MISSING_STUDENT }),
    },
    "journal.approve": {
      routes: ["PATCH /api/instructor/journals/:id/review"],
      reset: true,
      request: (w) => ({ method: "PATCH", path: `/api/instructor/journals/${w.fx.records.it.journalId}/review`, body: { notes: "B-FX noted." } }),
      check: (w, token) =>
        byId({
          token,
          method: "PATCH",
          route: (id) => `/api/instructor/journals/${id}/review`,
          inside: w.fx.records.it.journalId,
          outside: w.fx.records.cs.journalId,
          missing: MISSING_RECORD,
          body: { notes: "B-FX noted." },
        }),
    },
    "evaluation.read": {
      routes: ["GET /api/instructor/trainees/:studentId/evaluation"],
      request: (w) => ({ method: "GET", path: `/api/instructor/trainees/${enc(w.fx.trainees.it)}/evaluation` }),
      check: (w, token) =>
        byId({ token, route: (id) => `/api/instructor/trainees/${enc(id)}/evaluation`, inside: w.fx.trainees.it, outside: w.fx.trainees.cs, missing: MISSING_STUDENT }),
    },
    "deployment.read": {
      routes: ["GET /api/instructor/trainees/:studentId/deployment"],
      request: (w) => ({ method: "GET", path: `/api/instructor/trainees/${enc(w.fx.trainees.it)}/deployment` }),
      check: (w, token) =>
        byId({ token, route: (id) => `/api/instructor/trainees/${enc(id)}/deployment`, inside: w.fx.trainees.it, outside: w.fx.trainees.cs, missing: MISSING_STUDENT }),
    },
    "company.read": {
      routes: ["GET /api/instructor/companies"],
      request: () => ({ method: "GET", path: "/api/instructor/companies" }),
      check: (w, token) =>
        list({
          token,
          route: "/api/instructor/companies",
          rows: (body) => body.companies.map((row) => row.id),
          shows: [w.fx.companies.a.id],
          hides: [w.fx.companies.b.id, w.lnCompany.id],
        }),
    },
    "supervisorProfile.read": {
      routes: ["GET /api/instructor/supervisors"],
      request: () => ({ method: "GET", path: "/api/instructor/supervisors" }),
      check: (w, token) =>
        list({
          token,
          route: "/api/instructor/supervisors",
          rows: (body) => body.supervisors.map((row) => row.supervisor_id),
          shows: [w.fx.supervisors.a1.id],
          hides: [w.fx.supervisors.b1.id, w.lnSupervisor],
        }),
    },
    "announcement.send": {
      routes: ["POST /api/instructor/announcements"],
      request: () => ({ method: "POST", path: "/api/instructor/announcements", body: { title: "B-FX matrix note", message: "B-FX matrix note." } }),
      check: async (w, token) => {
        const problems = [];
        try {
          // Their section: the IT trainee only. Another program's section: nobody they may reach.
          const inside = await call(token, "POST", "/api/instructor/announcements", { title: "B-FX matrix note", message: "B-FX matrix note.", block_id: w.fx.blocks.it });
          if (!ok(inside.response.status)) problems.push(`in scope answered ${inside.response.status}`);
          else if (inside.body.recipients !== 1) problems.push(`in scope reached ${inside.body.recipients} people, not 1`);
          const outside = await call(token, "POST", "/api/instructor/announcements", { title: "B-FX matrix note", message: "B-FX matrix note.", block_id: w.fx.blocks.cs });
          if (ok(outside.response.status)) problems.push(`out of scope reached ${outside.body.recipients} people outside the sections`);
          return problems;
        } finally {
          await sql(`DELETE FROM notifications WHERE title = 'Announcement: B-FX matrix note'`);
        }
      },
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
      reset: true,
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
    "evaluation.create": {
      routes: ["POST /api/evaluations"],
      request: (w) => ({ method: "POST", path: "/api/evaluations", body: ratingBody(w.fx.trainees.it) }),
      check: async (w, token) => {
        const problems = await byId({
          token,
          method: "POST",
          route: () => "/api/evaluations",
          inside: w.fx.trainees.it,
          outside: w.fx.trainees.cs,
          missing: MISSING_STUDENT,
          body: ratingBody,
        });
        await sql(`DELETE FROM evaluations WHERE comments = 'B-FX matrix rating'`);
        return problems;
      },
    },
    "evaluation.update": {
      // The one FM-13 form is shared by every campus: only a system-scoped coordinator (or the Director) revises it.
      // Nothing here rewrites the live form (api.test.cjs fills it in beside this file): the gate is read with a
      // body the route refuses once past it. A campus coordinator is 403 before the body is read, with a valid body
      // too, and the form in use is the same afterwards; a system coordinator is past the gate (400, not 403).
      routes: ["PUT /api/coordinator/evaluation-form"],
      request: () => ({ method: "PUT", path: "/api/coordinator/evaluation-form", body: {} }),
      check: async (w, token) => {
        const problems = [];
        const formId = async () => (await call(token, "GET", "/api/evaluation-form")).body.form?.id ?? null;
        const before = await formId();
        const valid = await finalEvaluationFormBody(token);
        for (const body of [{}, valid]) {
          const campus = await call(token, "PUT", "/api/coordinator/evaluation-form", body);
          if (campus.response.status !== 403 || campus.body.code !== "FORM_IS_SHARED") {
            problems.push(`a campus coordinator got ${campus.response.status} ${JSON.stringify(campus.body).slice(0, 80)}, not 403 FORM_IS_SHARED`);
          }
        }
        if ((await formId()) !== before) problems.push("the form changed under a campus coordinator");
        if ((await call(token, "GET", "/api/evaluation-form")).body.can_edit !== false) problems.push("a campus coordinator is told they can edit the form");
        const system = await login("coordinator", w.fx.coordinators.system.email, w.fx.coordinators.system.password);
        const past = await call(system.token, "PUT", "/api/coordinator/evaluation-form", {});
        if (past.response.status !== 400) problems.push(`a system coordinator got ${past.response.status}, not 400 (past the gate, refused for the empty form)`);
        if ((await call(system.token, "GET", "/api/evaluation-form")).body.can_edit !== true) problems.push("a system coordinator is told they cannot edit the form");
        return problems;
      },
    },
    "requirement.create": {
      // A coordinator's new requirement is asked of the programs inside their grant, never of every program
      // (services/requirementScope.ts defaultTargets). Made retired, so nobody is told, and removed after.
      routes: ["POST /api/coordinator/requirements"],
      request: () => ({ method: "POST", path: "/api/coordinator/requirements", body: { name: `${PREFIX}matrix requirement (refused)`, sort_order: 990, is_active: false } }),
      check: async (w, token) => {
        const name = `${PREFIX}matrix requirement`;
        await sql(`DELETE FROM ojt_requirements WHERE name = $1`, [name]);
        try {
          const added = await call(token, "POST", "/api/coordinator/requirements", { name, sort_order: 990, is_active: false });
          if (added.response.status !== 201) return [`answered ${added.response.status} ${JSON.stringify(added.body).slice(0, 160)}`];
          const row = (await sql(`SELECT applies_to FROM ojt_requirements WHERE id = $1`, [added.body.requirement.id]))[0];
          const programs = row.applies_to?.program_ids ?? [];
          return programs.length === 1 && programs[0] === w.fx.acBsitId ? [] : [`asked of ${JSON.stringify(row.applies_to)}, not the grant's one program`];
        } finally {
          await sql(`DELETE FROM ojt_requirements WHERE name = $1`, [name]);
        }
      },
    },
    "requirement.update": {
      // One asked of the grant's program is changed; one asked only of a program outside it answers as one that does not exist.
      routes: ["PUT /api/coordinator/requirements/:id"],
      request: () => ({ method: "PUT", path: `/api/coordinator/requirements/${MISSING_RECORD}`, body: { name: `${PREFIX}matrix requirement (refused)`, sort_order: 991 } }),
      check: async (w, token) => {
        const made = async (label, programId) =>
          (await sql(
            `INSERT INTO ojt_requirements (name, sort_order, is_active, applies_to) VALUES ($1, 991, FALSE, $2::jsonb)
             ON CONFLICT (name) DO UPDATE SET applies_to = EXCLUDED.applies_to RETURNING id`,
            [`${PREFIX}matrix requirement ${label}`, JSON.stringify({ program_ids: [programId], block_ids: [] })]
          ))[0].id;
        const inside = await made("inside", w.fx.acBsitId);
        const outside = await made("outside", w.fx.acBscsId);
        try {
          return await byId({
            token,
            method: "PUT",
            route: (id) => `/api/coordinator/requirements/${id}`,
            inside,
            outside,
            missing: MISSING_RECORD,
            body: () => ({ name: `${PREFIX}matrix requirement inside`, sort_order: 991, is_active: false }),
          });
        } finally {
          await sql(`DELETE FROM ojt_requirements WHERE id = ANY($1::int[])`, [[inside, outside]]);
        }
      },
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
          // In scope: active stays active. Outside: the fixture's own
          // Lingayen supervisor (no interns), asked to deactivate; while the
          // hole is open it is deactivated, and the fixture makes it active
          // again. Once closed, 404 as for a missing supervisor.
          body: (id) => ({ is_active: id === w.fx.supervisors.a1.id }),
        }).finally(() => buildOrgFixture()),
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
      // A supervisor account, not a trainee: a new trainee joins the running
      // term (trigger, migration 021), which the Terms page counts for every
      // campus, so api.test.cjs's term counts would see it come and go.
      routes: ["POST /api/coordinator/supervisors"],
      request: () => ({ method: "POST", path: "/api/coordinator/supervisors", body: {} }),
      check: async (w, token) => {
        const id = `${PREFIX}NEW-SUP-${Date.now().toString(36)}`.toUpperCase();
        try {
          const problems = await succeeds({
            token,
            method: "POST",
            route: "/api/coordinator/supervisors",
            body: {
              supervisor_id: id,
              email: `${id.toLowerCase()}@internet.test`,
              password: "StartingPass123!",
              name: `${PREFIX}Made Supervisor`,
              company: w.fx.companies.a.name,
            },
          });
          if (problems.length > 0) return problems;
          const [made] = await sql(`SELECT supervisor_id FROM supervisors WHERE supervisor_id = $1`, [id]);
          return made ? [] : ["answered 2xx but no supervisor was made"];
        } finally {
          await sql(`DELETE FROM supervisors WHERE supervisor_id = $1`, [id]);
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

/** A rating of a trainee (POST /api/evaluations): feedback from the trainee, the supervisor's or a teacher's. */
function ratingBody(studentId) {
  return { student_id: studentId, category: "B-FX matrix", rating: 4, comments: "B-FX matrix rating" };
}

/** A valid save of the form in use (its own name, scale and criteria), for a request that must be refused before it is read. */
async function finalEvaluationFormBody(token) {
  const { body } = await call(token, "GET", "/api/evaluation-form");
  const form = body.form;
  return { name: form?.name ?? "B-FX form", scale_max: form?.scale_max ?? 5, criteria: (form?.criteria ?? []).map((c) => ({ label: c.label, description: c.description ?? "" })) };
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
    // Only before a probe that decides a record: the log or report back to
    // "waiting". Rebuilding before every cell loaded the API enough to slow
    // a timed test running beside this file (audit-scope-perf.test.cjs).
    if (probe.reset) await buildOrgFixture();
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
  // The Instructor's rows (their API cells are walked below, since Task 6).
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

test("the shared records: the Director adds and changes requirements over every program; the administrator never", () => {
  // Every-program requirements and the FM-13 form are changed by staff covering every campus: the
  // Director (a system grant) or a system-scope coordinator; a coordinator otherwise inside the grant.
  assert.equal(can("director", "requirement", "create"), "system");
  assert.equal(can("director", "requirement", "update"), "system");
  assert.equal(can("director", "evaluation", "update"), "system");
  assert.equal(can("coordinator", "requirement", "create"), "grant");
  assert.equal(can("coordinator", "requirement", "update"), "grant");
  for (const role of ["admin", "instructor", "student", "supervisor"]) {
    assert.equal(can(role, "requirement", "create"), "none", role);
    assert.equal(can(role, "requirement", "update"), "none", role);
    assert.equal(can(role, "evaluation", "update"), "none", role);
  }
  assert.deepEqual(permissionFor("POST /api/coordinator/requirements", "director"), { resource: "requirement", action: "create" });
  assert.deepEqual(permissionFor("PUT /api/coordinator/requirements/:id", "director"), { resource: "requirement", action: "update" });
  assert.deepEqual(permissionFor("PUT /api/coordinator/requirements/:id/deliverable", "director"), { resource: "requirement", action: "update" });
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
    if (allowed !== "none" && NO_ROUTE_YET[cell.key]) t.diagnostic(`can() only: ${NO_ROUTE_YET[cell.key]}`);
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
