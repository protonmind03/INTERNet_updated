/*
| API tests: Iterations 21 to 23 and the PSU redesign.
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
const { dayRulesFixture, jsonBody, localTestPool, needsWrites, runBackendScript, shiftDay, supervisorSession, systemCoordinatorToken, signedIn } = require("./apiShared.cjs");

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
