/*
| Helpers the API test files share: api.test.cjs and the api-*.part.cjs it loads (G-4).
| They all run in one process, so the sessions kept here are shared, as before.
*/
const assert = require("node:assert/strict");
const fs = require("node:fs");
const nodePath = require("node:path");
const { apiBaseUrl, allowedLocalHosts, jsonRequest, sampleFiles, authHeaders, login } = require("./helpers.cjs");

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
       WHERE NOT EXISTS (SELECT 1 FROM role_grants WHERE account_kind = 'faculty' AND account_id = $1 AND role = 'coordinator' AND scope_kind = 'system' AND revoked_at IS NULL)
       ON CONFLICT DO NOTHING`,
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

function readRoutes() {
  const routes = [];
  for (const file of ["server.ts", "routes/extensions.ts", "routes/console.ts", "routes/academics.ts", "routes/supervisorDesk.ts", "routes/offlineTimeIn.ts", "routes/attachments.ts", "routes/programme.ts", "routes/deliverables.ts", "routes/requirements.ts", "routes/evaluationForm.ts", "routes/appeals.ts", "routes/messages.ts", "routes/formPrefill.ts", "routes/accountDetails.ts", "routes/projections.ts", "routes/institution.ts", "routes/timeRecord.ts", "routes/passkeys.ts", "routes/traineeRecord.ts", "routes/clearance.ts", "routes/director.ts", "routes/admin.ts", "routes/finalGrades.ts", "routes/htes.ts", "routes/overtime.ts", "routes/geofence.ts", "routes/companyChoices.ts", "routes/monitoringPlan.ts", "routes/hardCopies.ts", "routes/completionDecision.ts", "routes/semesters.ts", "routes/roles.ts", "routes/instructor.ts", "routes/instructorAccounts.ts", "routes/departments.ts", "routes/supervisorProfile.ts", "routes/templates.ts", "routes/imports.ts", "routes/opsCenter.ts", "routes/query.ts", "routes/announcements.ts", "routes/offlineReports.ts", "routes/logins.ts", "routes/studentBasics.ts", "routes/timeClock.ts", "routes/attendanceFixes.ts", "routes/supervisorAttendance.ts", "routes/studentHome.ts", "routes/notificationInbox.ts", "routes/scheduleView.ts", "routes/coordinatorAccounts.ts", "routes/coordinatorOversight.ts", "routes/tasks.ts", "routes/evaluations.ts", "routes/profiles.ts", "routes/supervisorInterns.ts", "routes/ojtSettings.ts"]) {
    const text = fs.readFileSync(
      nodePath.join(__dirname, "..", "src", file),
      "utf8"
    );
    const pattern =
      /\bapp\.(get|post|put|patch|delete)\(\s*(["'`])([^"'`]+)\2/g;
    const starts = [...text.matchAll(pattern)];
    // Role lists kept in a constant, e.g. `const ALL_MESSAGING_ROLES: Role[] = ["student", ...]`.
    const roleLists = new Map(
      [...text.matchAll(/\bconst\s+(\w+)\s*(?::\s*[\w<>\[\]\s]+)?=\s*\[([^\]]*)\]/g)].map((m) => [
        m[1],
        [...m[2].matchAll(/"(\w+)"/g)].map((r) => r[1]),
      ])
    );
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
      if (roleCall) {
        const named = roleCall[1].trim();
        if (/^\w+$/.test(named)) {
          assert.ok(roleLists.has(named), `${file}: requireRole(${named}) names a role list the sweep cannot find`);
          roles = roleLists.get(named);
        } else roles = [...roleCall[1].matchAll(/"(\w+)"/g)].map((m) => m[1]);
      }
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


const shiftDay = (date, days) => {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
};

const needsWrites = (t) => {
  if (process.env.ALLOW_TEST_WRITES === "true") return false;
  t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
  return true;
};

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

/**
 * The demo student's and coordinator's sign-in, made once for api.test.cjs
 * and every part it loads, whichever asks first (one sign-in, as before the
 * split: seven at once would trip the sign-in limit).
 */
let signing;
function signedIn() {
  const { login, studentEmail, studentPassword, coordinatorEmail, coordinatorPassword } = require("./helpers.cjs");
  signing ??= Promise.all([
    login("student", studentEmail, studentPassword),
    login("coordinator", coordinatorEmail, coordinatorPassword),
  ]).then(([studentLogin, coordinatorLogin]) => ({
    student: studentLogin.student,
    studentToken: studentLogin.token,
    coordinator: coordinatorLogin.coordinator,
    coordinatorToken: coordinatorLogin.token,
  }));
  return signing;
}

module.exports = { signedIn, dayRulesFixture, fillParams, jsonBody, localTestPool, needsWrites, readRoutes, rejectionFixture, runBackendScript, shiftDay, supervisorEmail, supervisorPassword, supervisorSession, sweepRoutes, sweepStatus, systemCoordinatorToken };
