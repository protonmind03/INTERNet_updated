// Exact PDFs of the official forms (Plan A, Task 8; design A, D-20).
//
// A trainee asks for a filled form as a PDF (POST /api/forms/render): the job
// forms.render_pdf fills the version's own .docx and has Gotenberg (LibreOffice)
// convert it; the PDF is kept in the private file store, keyed by the version and
// the sha256 of the answers, so the same request again is answered at once. The
// trainee polls GET /api/forms/render/:id and downloads /api/forms/render/:id/file;
// both are the owner's only.
//
// The conversion test needs a Gotenberg: GOTENBERG_URL (locally
// `docker run --rm -p 3300:3000 gotenberg/gotenberg:8.40.0`, CI has a service container).
// Without it that test skips and says so. The "converter down" test needs no Docker:
// its server points GOTENBERG_URL at a port nothing listens on.
//
// Publishing FM-13 needs an active Director, so this file has a database and API
// servers of its own (migrated fresh, the real server.ts, dropped at the end).
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { after, before, test } = require("node:test");
const bcrypt = require("bcryptjs");
const { Client, Pool } = require("pg");

require("tsx/cjs");
const { approveVersion } = require("../src/templates/lifecycle.ts");
const { seedTemplateFiles } = require("../src/templates/seed.ts");
const pdf = require("../src/templates/pdf.ts");

const backendDir = path.join(__dirname, "..");
const OWN_DB = `internet_ojt_t8_${process.pid}`;
const adminUrl = new URL(process.env.DATABASE_PUBLIC_URL);
adminUrl.pathname = "/postgres";
const ownUrl = new URL(process.env.DATABASE_PUBLIC_URL);
ownUrl.pathname = `/${OWN_DB}`;
// The API's port is a free one the system hands out, at each start: a port worked out from
// the pid could be the one another test file's server holds (node --test runs files at once),
// and then this file would talk to that server while its own had died.
let PORT = 0;
let base = "";
const PASSWORD = "Made-Up-Trainee-8!";
const NAME = "Made Up Trainee Eight";
const GOTENBERG = process.env.GOTENBERG_URL || "";
const CODE = "FM-AA-INT-13";

async function onAdmin(text) {
  const client = new Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    await client.query(text);
  } finally {
    await client.end();
  }
}

/** A port nothing listens on: taken from the system, then let go. */
function closedPort() {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

let pool;
let server = null;
const tokens = {};
let v1;

/** No request to this file's API may hang the file: each gives up after this long. */
const REQUEST_TIMEOUT_MS = 30_000;

/** The last lines the spawned server wrote, said when it stops or dies unasked. */
function serverTail(child) {
  return child.output.join("").split(/\r?\n/).slice(-30).join("\n");
}

/**
 * Starts the real server on this file's database with `env` added; stops the one before.
 * A server that exits before it is ready fails at once with its own last lines.
 */
async function startServer(env) {
  await stopServer();
  PORT = await closedPort();
  base = `http://127.0.0.1:${PORT}`;
  const child = spawn(process.execPath, [require.resolve("tsx/cli"), path.join(backendDir, "src", "server.ts")], {
    cwd: backendDir,
    env: { ...process.env, GOTENBERG_URL: "", ...env, DATABASE_PUBLIC_URL: ownUrl.toString(), PORT: String(PORT), API_BASE_URL: base },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.output = [];
  const keep = (chunk) => {
    child.output.push(String(chunk));
    if (child.output.length > 200) child.output.splice(0, child.output.length - 200);
  };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  child.exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  server = child;
  for (let i = 0; i < 90; i += 1) {
    if (child.exitCode !== null || child.signalCode !== null) {
      server = null;
      throw new Error(`the API exited before it was ready (code ${child.exitCode}, signal ${child.signalCode}):\n${serverTail(child)}`);
    }
    const ready = await fetch(`${base}/api/health/ready`, { signal: AbortSignal.timeout(5_000) }).then((r) => r.ok, () => false);
    // Ready, and the answer came from this server: it is still running.
    if (ready && child.exitCode === null && child.signalCode === null) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  await stopServer();
  throw new Error(`the API did not start in 90 s:\n${serverTail(child)}`);
}

/**
 * Stops this file's server. Never waits for an 'exit' that already happened (a server that
 * died on its own), and a server that ignores SIGTERM for 10 s is killed outright.
 */
async function stopServer() {
  const child = server;
  if (!child) return;
  server = null;
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
    const stopped = await Promise.race([child.exited.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 10_000).unref())]);
    if (!stopped) {
      child.kill("SIGKILL");
      await Promise.race([child.exited, new Promise((resolve) => setTimeout(resolve, 5_000).unref())]);
    }
  }
  // Its port is free again before the next one starts.
  await new Promise((resolve) => setTimeout(resolve, 300));
}

/** Fails the test at once when this file's server died while the test used it. */
function assertServerAlive() {
  if (server && (server.exitCode !== null || server.signalCode !== null)) {
    assert.fail(`the API exited during the test (code ${server.exitCode}, signal ${server.signalCode}):\n${serverTail(server)}`);
  }
}

async function signIn(role, email) {
  const login = await call("POST", `/api/login/${role}`, { email, password: PASSWORD }, null);
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return login.body.token;
}

before(async () => {
  await onAdmin(`DROP DATABASE IF EXISTS "${OWN_DB}" WITH (FORCE)`);
  await onAdmin(`CREATE DATABASE "${OWN_DB}"`);
  const migrate = spawnSync("npm run -s db:migrate", { cwd: backendDir, env: { ...process.env, DATABASE_PUBLIC_URL: ownUrl.toString() }, shell: true, encoding: "utf8" });
  assert.equal(migrate.status, 0, migrate.stderr);
  pool = new Pool({ connectionString: ownUrl.toString(), max: 10 });
  const seeded = await seedTemplateFiles(pool);
  assert.deepEqual(seeded.problems, []);
  const campus = (await pool.query(`SELECT id FROM campuses WHERE code = 'LN'`)).rows[0].id;
  const hash = await bcrypt.hash(PASSWORD, 4);
  await pool.query(`INSERT INTO directors (director_id, email, password, name, is_active, must_change_password) VALUES ('T8-DIR', 't8-dir@x.test', 'x', 'Made Up Director', TRUE, FALSE)`);
  await pool.query(
    `INSERT INTO students (student_id, email, password, name, campus_id, must_change_password) VALUES
       ('T8-STU-1', 't8-stu1@x.test', $1, $2, $3, FALSE),
       ('T8-STU-2', 't8-stu2@x.test', $1, 'Made Up Trainee Nine', $3, FALSE)`,
    [hash, NAME, campus]
  );
  const v = (await pool.query(`SELECT v.id FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id WHERE t.code = $1 AND v.version = '1.0'`, [CODE])).rows[0];
  await approveVersion({ db: pool, actor: { role: "director", id: "T8-DIR" } }, v.id, { confirmText: `PUBLISH ${CODE} v1.0`, reason: "Checked against the PSU original." });
  v1 = (await pool.query(`SELECT id, status, sha256 FROM form_template_versions WHERE id = $1`, [v.id])).rows[0];
  assert.equal(v1.status, "published");
});

after(async () => {
  await stopServer();
  if (pool) await pool.end();
  await new Promise((resolve) => setTimeout(resolve, 500));
  await onAdmin(`DROP DATABASE IF EXISTS "${OWN_DB}" WITH (FORCE)`);
});

async function call(method, route, body, as) {
  assertServerAlive();
  let response;
  try {
    response = await fetch(`${base}${route}`, {
      method,
      headers: { ...(as ? { Authorization: `Bearer ${as}` } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    assertServerAlive();
    throw error;
  }
  const type = response.headers.get("content-type") || "";
  if (type.includes("application/pdf")) return { status: response.status, type, bytes: new Uint8Array(await response.arrayBuffer()) };
  const text = await response.text();
  return { status: response.status, type, body: text && type.includes("json") ? JSON.parse(text) : {} };
}

const answers = (extra = {}) => ({
  campus: { name: "Lingayen Campus" },
  student: { name: NAME },
  company: { name: "Made Up Trading Co.", address: "Lingayen, Pangasinan" },
  deployment: { required_hours: "486", start_date: "02-Feb-2026", end_date: "29-May-2026" },
  supervisor: { name: "Made Up Supervisor" },
  input: { points_a: "18", ojt_grade: "1.50" },
  ...extra,
});

/** Polls the render until `until(render)` holds, or `seconds` pass. */
async function pollRender(id, as, until, seconds = 60) {
  let last;
  for (let i = 0; i < seconds * 2; i += 1) {
    last = await call("GET", `/api/forms/render/${id}`, undefined, as);
    assert.equal(last.status, 200, JSON.stringify(last.body));
    if (until(last.body.render)) return last.body.render;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.fail(`the render did not get there in ${seconds} s: ${JSON.stringify(last.body)}`);
}

/** The PDF's pages and its text (pdfjs-dist, a dev dependency). */
async function pdfText(bytes) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: bytes, useSystemFonts: false, isEvalSupported: false });
  const doc = await task.promise;
  try {
    let text = "";
    for (let n = 1; n <= doc.numPages; n += 1) {
      const content = await (await doc.getPage(n)).getTextContent();
      text += `${content.items.map((item) => item.str).join(" ")}\n`;
    }
    return { pages: doc.numPages, text };
  } finally {
    // Its fake worker and streams let go, so the file can end.
    await task.destroy();
  }
}

// ---------------------------------------------------------------- in-process

test("staff: a supervisor or coordinator gets a trainee's FM-13 they see, filed under the trainee; nothing else, no one else's", async () => {
  const before = process.env.GOTENBERG_URL;
  process.env.GOTENBERG_URL = `http://127.0.0.1:${await closedPort()}`;
  try {
    const campus = (await pool.query(`SELECT id FROM campuses WHERE code = 'LN'`)).rows[0].id;
    const other = (await pool.query(`SELECT id FROM campuses WHERE id <> $1 ORDER BY id LIMIT 1`, [campus])).rows[0].id;
    await pool.query(`INSERT INTO supervisors (supervisor_id, email, password, name, is_active) VALUES ('T8-SUP', 't8-sup@x.test', 'x', 'Made Up Supervisor', TRUE) ON CONFLICT DO NOTHING`);
    await pool.query(`UPDATE students SET supervisor_id = 'T8-SUP' WHERE student_id = 'T8-STU-1'`);
    const send = async () => undefined;
    const data = answers({ input: { points_a: "16" } });
    const supervisor = { db: pool, actor: { role: "supervisor", id: "T8-SUP" }, scope: { kind: "supervisor", supervisorId: "T8-SUP" } };
    const grants = (campuses) => ({ kind: "grants", role: "coordinator", campuses, colleges: [], programs: [], sections: [], system: false });
    const coordinator = { db: pool, actor: { role: "coordinator", id: "T8-CRD" }, scope: grants([campus]) };
    const elsewhere = { db: pool, actor: { role: "coordinator", id: "T8-CRD-2" }, scope: grants([other]) };
    const code = (promise) => promise.then(() => "ok", (error) => error.code);

    // The supervisor's own intern: made, and kept as the trainee's render.
    const { render } = await pdf.requestRender(supervisor, { code: CODE, version_id: v1.id, data, student_id: "T8-STU-1" }, send);
    assert.equal((await pool.query(`SELECT student_id FROM form_renders WHERE id = $1`, [render.id])).rows[0].student_id, "T8-STU-1");
    assert.equal((await pdf.renderView(supervisor, render.id)).id, render.id);
    // The same answers from the coordinator of the trainee's campus: the same render; and the trainee reads it too.
    assert.equal((await pdf.requestRender(coordinator, { code: CODE, version_id: v1.id, data, student_id: "T8-STU-1" }, send)).render.id, render.id);
    assert.equal((await pdf.renderView({ db: pool, actor: { role: "student", id: "T8-STU-1" } }, render.id)).id, render.id);

    // Someone not theirs: "not found", as one that does not exist.
    assert.equal(await code(pdf.requestRender(supervisor, { code: CODE, version_id: v1.id, data, student_id: "T8-STU-2" }, send)), "NOT_FOUND");
    assert.equal(await code(pdf.requestRender(elsewhere, { code: CODE, version_id: v1.id, data, student_id: "T8-STU-1" }, send)), "NOT_FOUND");
    assert.equal(await code(pdf.renderView(elsewhere, render.id)), "NOT_FOUND");
    assert.equal(await code(pdf.renderView({ db: pool, actor: { role: "student", id: "T8-STU-2" } }, render.id)), "NOT_FOUND");
    // A trainee is named, and only FM-13 is made by staff.
    assert.equal(await code(pdf.requestRender(supervisor, { code: CODE, version_id: v1.id, data }, send)), "BAD_STUDENT");
    assert.equal(await code(pdf.requestRender(supervisor, { code: "FM-AA-INT-17", version_id: v1.id, data, student_id: "T8-STU-1" }, send)), "FORBIDDEN");
    // Other roles never; a trainee naming someone else still gets their own.
    assert.equal(await code(pdf.requestRender({ db: pool, actor: { role: "instructor", id: "T8-INS" } }, { code: CODE, version_id: v1.id, data, student_id: "T8-STU-1" }, send)), "FORBIDDEN");
    const own = await pdf.requestRender({ db: pool, actor: { role: "student", id: "T8-STU-2" } }, { code: CODE, version_id: v1.id, data, student_id: "T8-STU-1" }, send);
    assert.equal((await pool.query(`SELECT student_id FROM form_renders WHERE id = $1`, [own.render.id])).rows[0].student_id, "T8-STU-2");
    await pool.query(`DELETE FROM form_renders WHERE id = ANY($1::int[])`, [[render.id, own.render.id]]);
  } finally {
    if (before === undefined) delete process.env.GOTENBERG_URL;
    else process.env.GOTENBERG_URL = before;
  }
});

test("renderPdf posts the .docx to Gotenberg's LibreOffice route and gives up after its timeout", async () => {
  // A stand-in converter: it records the request, and answers only when told to.
  const seen = [];
  let answer = true;
  const fake = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ url: req.url, method: req.method, type: req.headers["content-type"], body: Buffer.concat(chunks).toString("latin1") });
      if (answer) res.writeHead(200, { "Content-Type": "application/pdf" }).end("%PDF-1.7\nmade up\n%%EOF");
    });
  });
  await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${fake.address().port}`;
  try {
    const out = await pdf.renderPdf(new Uint8Array([0x50, 0x4b, 3, 4]), { url });
    assert.equal(Buffer.from(out).toString("latin1").slice(0, 5), "%PDF-");
    assert.equal(seen[0].method, "POST");
    assert.equal(seen[0].url, "/forms/libreoffice/convert");
    assert.match(seen[0].type, /^multipart\/form-data; boundary=/);
    assert.match(seen[0].body, /filename="form\.docx"/);
    assert.equal(pdf.RENDER_TIMEOUT_MS, 30_000, "the converter is given 30 s");
    answer = false;
    const started = Date.now();
    await assert.rejects(pdf.renderPdf(new Uint8Array([1]), { url, timeoutMs: 300 }), /did not answer in time|timed out|aborted/i);
    assert.ok(Date.now() - started < 5000);
  } finally {
    fake.closeAllConnections();
    await new Promise((resolve) => fake.close(resolve));
  }
  await assert.rejects(pdf.renderPdf(new Uint8Array([1]), { url: "" }), /not set up/i);
});

test("the cache key is the version and the sha256 of the answers, whatever their key order", () => {
  const a = pdf.answersSha256({ b: 1, a: { y: "2", x: [1, { q: true, p: null }] } });
  const b = pdf.answersSha256({ a: { x: [1, { p: null, q: true }], y: "2" }, b: 1 });
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, b);
  assert.notEqual(a, pdf.answersSha256({ b: 2, a: { y: "2", x: [1, { q: true, p: null }] } }));
});

test("the job claims a render once across two replicas: one conversion, one file", async () => {
  const row = (
    await pool.query(
      `INSERT INTO form_renders (student_id, version_id, data_sha256, data) VALUES ('T8-STU-1', $1, $2, $3) RETURNING id`,
      [v1.id, pdf.answersSha256({ student: { name: "Twice" } }), JSON.stringify({ student: { name: "Twice" } })]
    )
  ).rows[0];
  let conversions = 0;
  const convert = async () => {
    conversions += 1;
    await new Promise((resolve) => setTimeout(resolve, 300));
    return new TextEncoder().encode("%PDF-1.7\nmade up\n%%EOF");
  };
  // Two replicas pick up the same render (a job sent twice, or one retried while the other still ran).
  await Promise.all([pdf.runRender(pool, row.id, { convert }), pdf.runRender(pool, row.id, { convert })]);
  assert.equal(conversions, 1);
  const done = (await pool.query(`SELECT status, file_key, data, attempts FROM form_renders WHERE id = $1`, [row.id])).rows[0];
  assert.equal(done.status, "done");
  assert.match(done.file_key, /\.pdf$/);
  assert.equal(done.data, null, "the answers are not kept once the PDF is made");
  assert.equal(done.attempts, 1);
  // Run again after it is done: nothing happens.
  await pdf.runRender(pool, row.id, { convert });
  assert.equal(conversions, 1);
  // Logged as a PDF of that version, with its file's sha256.
  const logged = (await pool.query(`SELECT format, sha256 FROM form_outputs WHERE student_id = 'T8-STU-1' AND version_id = $1`, [v1.id])).rows;
  assert.deepEqual(logged, [{ format: "pdf", sha256: v1.sha256 }]);
});

test("a failed conversion is retried: the render waits again, and after the last try it is failed and its answers dropped", async () => {
  const row = (
    await pool.query(
      `INSERT INTO form_renders (student_id, version_id, data_sha256, data) VALUES ('T8-STU-1', $1, $2, $3) RETURNING id`,
      [v1.id, pdf.answersSha256({ student: { name: "Down" } }), JSON.stringify({ student: { name: "Down" } })]
    )
  ).rows[0];
  const convert = async () => {
    throw new Error("connect ECONNREFUSED");
  };
  for (let attempt = 1; attempt <= pdf.RENDER_ATTEMPTS - 1; attempt += 1) {
    await assert.rejects(pdf.runRender(pool, row.id, { convert }), /ECONNREFUSED/, "thrown, so the queue tries again");
    const now = (await pool.query(`SELECT status, attempts, data IS NOT NULL AS kept FROM form_renders WHERE id = $1`, [row.id])).rows[0];
    assert.deepEqual(now, { status: "retrying", attempts: attempt, kept: true });
  }
  await assert.rejects(pdf.runRender(pool, row.id, { convert }), /ECONNREFUSED/);
  const last = (await pool.query(`SELECT status, attempts, data, file_key FROM form_renders WHERE id = $1`, [row.id])).rows[0];
  assert.deepEqual(last, { status: "failed", attempts: pdf.RENDER_ATTEMPTS, data: null, file_key: null });
  assert.equal(pdf.RENDER_ATTEMPTS, 4, "the first try and 3 retries");
});

test("a render whose job was never queued (the queue not started yet) is queued again when the app polls, once per 10 s", async () => {
  const row = (
    await pool.query(
      `INSERT INTO form_renders (student_id, version_id, data_sha256, data, updated_at) VALUES ('T8-STU-1', $1, $2, $3, NOW() - interval '1 minute') RETURNING id`,
      [v1.id, pdf.answersSha256({ student: { name: "Lost" } }), JSON.stringify({ student: { name: "Lost" } })]
    )
  ).rows[0];
  const sent = [];
  const send = async (id) => sent.push(id);
  const own = { db: pool, actor: { role: "student", id: "T8-STU-1" } };
  assert.equal((await pdf.renderView(own, row.id, send)).status, "queued");
  assert.deepEqual(sent, [row.id]);
  // Polled again at once: not sent twice.
  await pdf.renderView(own, row.id, send);
  assert.deepEqual(sent, [row.id]);
  // Another trainee's poll is "not found", and sends nothing.
  await assert.rejects(pdf.renderView({ db: pool, actor: { role: "student", id: "T8-STU-2" } }, row.id, send), (e) => e.status === 404);
  assert.deepEqual(sent, [row.id]);
});

// ---------------------------------------------------------------- review round 1

/** requestRender in this process, with the converter "set up" and `send` recorded. */
async function askInProcess(student, data, sent) {
  const before = process.env.GOTENBERG_URL;
  process.env.GOTENBERG_URL = "http://127.0.0.1:9";
  try {
    return await pdf.requestRender({ db: pool, actor: { role: "student", id: student } }, { code: CODE, version_id: v1.id, data }, async (id) => sent.push(id));
  } finally {
    if (before === undefined) delete process.env.GOTENBERG_URL;
    else process.env.GOTENBERG_URL = before;
  }
}
const fakePdf = async () => new TextEncoder().encode("%PDF-1.7\nmade up\n%%EOF");
async function insertRender(student, data, columns) {
  const names = Object.keys(columns);
  const values = Object.values(columns);
  return (
    await pool.query(
      `INSERT INTO form_renders (student_id, version_id, data_sha256, data${names.map((n) => `, ${n}`).join("")})
       VALUES ($1, $2, $3, $4${values.map((_, i) => `, $${i + 5}`).join("")}) RETURNING id`,
      [student, v1.id, pdf.answersSha256(data), JSON.stringify(data), ...values]
    )
  ).rows[0].id;
}
const renderRow = async (id) => (await pool.query(`SELECT status, attempts, file_key, data IS NOT NULL AS kept FROM form_renders WHERE id = $1`, [id])).rows[0];

test("M1: a render left 'rendering' by a replica that stopped is reset and queued again when the same answers are asked for", async () => {
  const data = { student: { name: "Stopped mid-way" } };
  const id = await insertRender("T8-STU-1", data, { status: "rendering", attempts: 4, started_at: new Date(Date.now() - 5 * 60e3) });
  const sent = [];
  const asked = await askInProcess("T8-STU-1", data, sent);
  assert.equal(asked.render.id, id);
  assert.equal(asked.render.status, "queued");
  assert.deepEqual(sent, [id], "sent once");
  assert.deepEqual(await renderRow(id), { status: "queued", attempts: 0, file_key: null, kept: true }, "its 4 tries given back");
  await pdf.runRender(pool, id, { convert: fakePdf });
  assert.equal((await renderRow(id)).status, "done");
  // One that is really still being made (started a moment ago) is left alone.
  const busy = await insertRender("T8-STU-1", { student: { name: "Busy" } }, { status: "rendering", attempts: 1, started_at: new Date() });
  const again = [];
  assert.equal((await askInProcess("T8-STU-1", { student: { name: "Busy" } }, again)).render.status, "rendering");
  assert.deepEqual(again, []);
  assert.equal((await renderRow(busy)).attempts, 1);
});

test("M1: a render left 'retrying' with no try for minutes (the queue ran out of tries) is queued again when polled; a recent one waits for its retry", async () => {
  const id = await insertRender("T8-STU-1", { student: { name: "Out of tries" } }, { status: "retrying", attempts: 2, updated_at: new Date(Date.now() - 10 * 60e3) });
  const sent = [];
  const own = { db: pool, actor: { role: "student", id: "T8-STU-1" } };
  const polled = await pdf.renderView(own, id, async (rid) => sent.push(rid));
  assert.equal(polled.status, "queued");
  assert.deepEqual(sent, [id]);
  assert.equal((await renderRow(id)).attempts, 2, "its tries so far still count (round 2, R4)");
  await pdf.runRender(pool, id, { convert: fakePdf });
  assert.equal((await renderRow(id)).status, "done");
  const recent = await insertRender("T8-STU-1", { student: { name: "Retry soon" } }, { status: "retrying", attempts: 1, updated_at: new Date(Date.now() - 30e3) });
  const none = [];
  assert.equal((await pdf.renderView(own, recent, async (rid) => none.push(rid))).status, "retrying");
  assert.deepEqual(none, []);
});

test("R4: a poll restarts a stale 'rendering' render with the try it lost counted, and fails it once its tries are used up", async () => {
  const own = { db: pool, actor: { role: "student", id: "T8-STU-1" } };
  const sent = [];
  // Its replica stopped on the 2nd try: queued again for the 3rd, not from 0.
  const id = await insertRender("T8-STU-1", { student: { name: "Crashed twice" } }, { status: "rendering", attempts: 2, started_at: new Date(Date.now() - 5 * 60e3) });
  assert.equal((await pdf.renderView(own, id, async (rid) => sent.push(rid))).status, "queued");
  assert.deepEqual(await renderRow(id), { status: "queued", attempts: 2, file_key: null, kept: true });
  assert.deepEqual(sent, [id]);
  // Its replica stopped on the last try (it may be what takes the replica down): failed, not tried again by polls.
  const last = await insertRender("T8-STU-1", { student: { name: "Crashed on the last" } }, { status: "rendering", attempts: pdf.RENDER_ATTEMPTS, started_at: new Date(Date.now() - 5 * 60e3) });
  const polled = await pdf.renderView(own, last, async (rid) => sent.push(rid));
  assert.equal(polled.status, "failed");
  assert.deepEqual(await renderRow(last), { status: "failed", attempts: pdf.RENDER_ATTEMPTS, file_key: null, kept: false });
  assert.deepEqual(sent, [id], "nothing sent for it");
});

test("R4: the wait before a 'retrying' render counts as stuck follows FORMS_PDF_RETRY_DELAY_SECONDS", () => {
  const before = process.env.FORMS_PDF_RETRY_DELAY_SECONDS;
  try {
    delete process.env.FORMS_PDF_RETRY_DELAY_SECONDS;
    assert.equal(pdf.retryDelaySeconds(), 10);
    assert.equal(pdf.retryStaleSeconds(), 8 * 10 + 60);
    process.env.FORMS_PDF_RETRY_DELAY_SECONDS = "60";
    assert.equal(pdf.retryStaleSeconds(), 8 * 60 + 60);
    process.env.FORMS_PDF_RETRY_DELAY_SECONDS = "nonsense";
    assert.equal(pdf.retryDelaySeconds(), 10);
  } finally {
    if (before === undefined) delete process.env.FORMS_PDF_RETRY_DELAY_SECONDS;
    else process.env.FORMS_PDF_RETRY_DELAY_SECONDS = before;
  }
});

test("R1: six requests at once with different answers: exactly 2 are queued, 4 refused (429)", async () => {
  await pool.query(`DELETE FROM form_renders WHERE student_id = 'T8-STU-2'`);
  // Every request on a connection of its own at once (opened beforehand), as on a busy server.
  const held = await Promise.all(Array.from({ length: 10 }, () => pool.connect()));
  for (const client of held) client.release();
  const sent = [];
  const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => askInProcess("T8-STU-2", { student: { name: `At once ${i}` } }, sent)));
  const queued = results.filter((r) => r.status === "fulfilled");
  const refused = results.filter((r) => r.status === "rejected");
  assert.equal(queued.length, 2, JSON.stringify(results.map((r) => r.reason?.code ?? r.value?.render?.status)));
  assert.equal(refused.length, 4);
  for (const r of refused) assert.ok(r.reason.status === 429 && r.reason.code === "TOO_MANY", String(r.reason));
  assert.equal(sent.length, 2, "a job for each queued render, sent after it was saved");
  const rows = (await pool.query(`SELECT count(*)::int AS n FROM form_renders WHERE student_id = 'T8-STU-2' AND status = 'queued'`)).rows[0].n;
  assert.equal(rows, 2);
  await pool.query(`DELETE FROM form_renders WHERE student_id = 'T8-STU-2'`);
});

test("R3: an FM-17 with 150 verified days is accepted; a list past the cap is not", async () => {
  await pool.query(`DELETE FROM form_renders WHERE student_id = 'T8-STU-2'`);
  assert.ok(pdf.MAX_LIST_ITEMS >= 365, "a year of days");
  const days = Array.from({ length: 150 }, (_, i) => ({ date: `${String((i % 28) + 1).padStart(2, "0")}-Mar-2026`, hours: "4.5", activity: "Encoded the day's deliveries" }));
  const sent = [];
  assert.equal((await askInProcess("T8-STU-2", { student: { name: NAME }, days }, sent)).render.status, "queued");
  await pool.query(`DELETE FROM form_renders WHERE student_id = 'T8-STU-2'`);
});

test("M2: a trainee has at most 2 unfinished renders: a third new one is refused (429), the same answers again are not", async () => {
  await pool.query(`DELETE FROM form_renders WHERE student_id = 'T8-STU-2'`);
  const first = { student: { name: "One" } };
  const second = { student: { name: "Two" } };
  const sent = [];
  const a = await askInProcess("T8-STU-2", first, sent);
  await askInProcess("T8-STU-2", second, sent);
  await assert.rejects(askInProcess("T8-STU-2", { student: { name: "Three" } }, sent), (e) => e.status === 429 && e.code === "TOO_MANY");
  // Asked again with the same answers: the render already waiting.
  assert.equal((await askInProcess("T8-STU-2", first, sent)).render.id, a.render.id);
  // Once one is done, a new one may wait.
  await pdf.runRender(pool, a.render.id, { convert: fakePdf });
  assert.equal((await askInProcess("T8-STU-2", { student: { name: "Three" } }, sent)).render.status, "queued");
});

test("M2, N3: long lists and very deep answers are refused with 400, never a server error", async () => {
  const sent = [];
  const long = { weeks: Array.from({ length: pdf.MAX_LIST_ITEMS + 1 }, () => ({ tasks: "x" })) };
  await assert.rejects(askInProcess("T8-STU-1", long, sent), (e) => e.status === 400 && e.code === "BAD_ANSWERS");
  let deep = {};
  for (let i = 0; i < 20_000; i += 1) deep = { a: deep };
  await assert.rejects(askInProcess("T8-STU-1", { input: deep }, sent), (e) => e.status === 400 && e.code === "BAD_ANSWERS");
  let deepList = [];
  for (let i = 0; i < 20_000; i += 1) deepList = [deepList];
  await assert.rejects(askInProcess("T8-STU-1", { input: deepList }, sent), (e) => e.status === 400 && e.code === "BAD_ANSWERS");
  assert.deepEqual(sent, []);
});

test("N5: the cache key includes the fill engine's version", () => {
  assert.equal(typeof pdf.RENDER_ENGINE, "number");
  const expected = require("node:crypto").createHash("sha256").update(`fill-engine:${pdf.RENDER_ENGINE}\n{"a":1}`).digest("hex");
  assert.equal(pdf.answersSha256({ a: 1 }), expected);
});

test("N2: a done render whose PDF is gone from the store is marked failed (409, not 500), and asking again queues it afresh", async () => {
  const data = { student: { name: "File lost" } };
  const id = await insertRender("T8-STU-1", data, { status: "done", attempts: 1, file_key: "1700000000000-abcdefabcdef.pdf" });
  await pool.query(`UPDATE form_renders SET data = NULL WHERE id = $1`, [id]);
  const own = { db: pool, actor: { role: "student", id: "T8-STU-1" } };
  await assert.rejects(pdf.renderFile(own, id), (e) => e.status === 409);
  assert.deepEqual(await renderRow(id), { status: "failed", attempts: 1, file_key: null, kept: false });
  // The renders these tests left unfinished go, so this one and the API tests below start under the cap.
  await pool.query(`DELETE FROM form_renders WHERE status IN ('queued', 'rendering', 'retrying')`);
  const sent = [];
  const again = await askInProcess("T8-STU-1", data, sent);
  assert.equal(again.render.status, "queued");
  assert.deepEqual(sent, [id]);
  await pool.query(`DELETE FROM form_renders WHERE status IN ('queued', 'rendering', 'retrying')`);
});

test("T8 N4: purgeOldRenders removes expired done/failed PDFs and rows, keeps recent/active ones, and retries on storage errors", async () => {
  assert.equal(pdf.renderRetentionDays({}), 7);
  assert.equal(pdf.renderRetentionDays({ FORMS_PDF_RETENTION_DAYS: "14" }), 14);
  assert.equal(pdf.renderRetentionDays({ FORMS_PDF_RETENTION_DAYS: "0" }), 7);
  assert.equal(pdf.renderRetentionDays({ FORMS_PDF_RETENTION_DAYS: "999" }), 365);

  const { JOB_NAMES } = require("../src/jobs/registry.ts");
  assert.ok(JOB_NAMES.includes("forms.purge_renders"), "forms.purge_renders is a registered job");

  const { newStoredFileName, readPrivateFile, savePrivateFile } = require("../src/services/privateFileStore.ts");
  const fakePdf = Buffer.from("%PDF-1.4\n%%EOF\n");
  const expiredKey = newStoredFileName("form.pdf");
  const freshKey = newStoredFileName("form.pdf");
  const retryKey = newStoredFileName("form.pdf");
  await savePrivateFile({ buffer: fakePdf, mimetype: "application/pdf", originalname: expiredKey, size: fakePdf.length }, expiredKey);
  await savePrivateFile({ buffer: fakePdf, mimetype: "application/pdf", originalname: freshKey, size: fakePdf.length }, freshKey);
  await savePrivateFile({ buffer: fakePdf, mimetype: "application/pdf", originalname: retryKey, size: fakePdf.length }, retryKey);

  const ins = async (sha, status, fileKey, ageDays) =>
    (
      await pool.query(
        `INSERT INTO form_renders (student_id, version_id, data_sha256, status, file_key, updated_at)
         VALUES ('T8-STU-1', $1, $2, $3, $4, NOW() - make_interval(days => $5)) RETURNING id`,
        [v1.id, sha, status, fileKey, ageDays]
      )
    ).rows[0].id;

  const expiredDone = await ins(pdf.answersSha256({ n4: "exp-done" }), "done", expiredKey, 10);
  const expiredFailed = await ins(pdf.answersSha256({ n4: "exp-fail" }), "failed", null, 10);
  const freshDone = await ins(pdf.answersSha256({ n4: "fresh-done" }), "done", freshKey, 2);
  const oldQueued = await ins(pdf.answersSha256({ n4: "old-queued" }), "queued", null, 10);
  const failDeleteId = await ins(pdf.answersSha256({ n4: "fail-del" }), "done", retryKey, 10);

  // Simulate a transient storage error on retryKey: that row stays so the next run retries; others are purged.
  const { deletePrivateFile } = require("../src/services/privateFileStore.ts");
  const first = await pdf.purgeOldRenders(pool, {
    retentionDays: 7,
    removeFile: async (key) => {
      if (key === retryKey) throw new Error("temporary storage outage");
      return deletePrivateFile(key);
    },
  });
  assert.equal(first.deleted, 2);
  assert.equal(first.filesRemoved, 1);
  assert.equal(first.failed, 1);

  const left = (
    await pool.query(`SELECT id FROM form_renders WHERE id = ANY($1::bigint[]) ORDER BY id`, [
      [expiredDone, expiredFailed, freshDone, oldQueued, failDeleteId],
    ])
  ).rows.map((r) => r.id);
  assert.deepEqual(left, [freshDone, oldQueued, failDeleteId]);

  await assert.rejects(() => readPrivateFile(expiredKey), (err) => err && (err.statusCode === 404 || err.code === "ENOENT"));
  assert.ok((await readPrivateFile(freshKey)).buffer.length > 0, "fresh PDF file is kept");

  // Second run succeeds and cleans up the previously failed row + its file.
  const second = await pdf.purgeOldRenders(pool, { retentionDays: 7 });
  assert.equal(second.deleted, 1);
  assert.equal(second.filesRemoved, 1);
  assert.equal(second.failed, 0);
  await assert.rejects(() => readPrivateFile(retryKey), (err) => err && (err.statusCode === 404 || err.code === "ENOENT"));

  // Clean up test rows/file.
  await deletePrivateFile(freshKey).catch(() => undefined);
  await pool.query(`DELETE FROM form_renders WHERE id = ANY($1::bigint[])`, [[freshDone, oldQueued]]);
});

// ---------------------------------------------------------------- through the API

test("with no converter set up the API says so (the app keeps its own PDF), and nothing is queued", async () => {
  await startServer({ GOTENBERG_URL: "" });
  tokens.one = await signIn("student", "t8-stu1@x.test");
  const off = await call("POST", "/api/forms/render", { code: CODE, version_id: v1.id, data: answers() }, tokens.one);
  assert.equal(off.status, 503, JSON.stringify(off.body));
  assert.equal(off.body.code, "PDF_OFF");
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM form_renders WHERE data_sha256 = $1`, [pdf.answersSha256(answers())])).rows[0].n, 0);
});

test(
  "a filled FM-13 converts to a one-or-more page PDF whose text contains the trainee name and \"FM-AA-INT-13\"",
  { skip: GOTENBERG ? false : "needs a Gotenberg: set GOTENBERG_URL (docker run --rm -p 3300:3000 gotenberg/gotenberg:8.40.0)" },
  async () => {
    await startServer({ GOTENBERG_URL: GOTENBERG });
    tokens.one = await signIn("student", "t8-stu1@x.test");
    tokens.two = await signIn("student", "t8-stu2@x.test");
    const asked = await call("POST", "/api/forms/render", { code: CODE, version_id: v1.id, data: answers() }, tokens.one);
    assert.equal(asked.status, 202, JSON.stringify(asked.body));
    const id = asked.body.render.id;
    assert.ok(["queued", "rendering"].includes(asked.body.render.status));
    const done = await pollRender(id, tokens.one, (r) => r.status === "done" || r.status === "failed");
    assert.equal(done.status, "done", JSON.stringify(done));
    assert.equal(done.ready, true);

    const file = await call("GET", `/api/forms/render/${id}/file`, undefined, tokens.one);
    assert.equal(file.status, 200);
    assert.match(file.type, /^application\/pdf/);
    const { pages, text } = await pdfText(file.bytes);
    assert.ok(pages >= 1, `${pages} pages`);
    assert.match(text, /Made Up Trainee Eight/);
    assert.match(text.replace(/\s+/g, ""), /FM-AA-INT-13/);

    // The same answers again: the kept PDF, at once.
    const again = await call("POST", "/api/forms/render", { code: CODE, version_id: v1.id, data: answers() }, tokens.one);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.render.id, id);
    assert.equal(again.body.render.status, "done");

    // Only the owner polls or downloads it.
    assert.equal((await call("GET", `/api/forms/render/${id}`, undefined, tokens.two)).status, 404);
    assert.equal((await call("GET", `/api/forms/render/${id}/file`, undefined, tokens.two)).status, 404);
  }
);

test("converter down: the .docx is still served, and the job is retried until it gives up", async () => {
  const port = await closedPort();
  await startServer({ GOTENBERG_URL: `http://127.0.0.1:${port}`, FORMS_PDF_RETRY_DELAY_SECONDS: "1" });
  tokens.one = await signIn("student", "t8-stu1@x.test");
  const data = answers({ input: { points_a: "17" } });
  const asked = await call("POST", "/api/forms/render", { code: CODE, version_id: v1.id, data }, tokens.one);
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  const id = asked.body.render.id;

  // Tried again: the attempts go up while it waits.
  const retrying = await pollRender(id, tokens.one, (r) => r.attempts >= 2, 60);
  assert.ok(["retrying", "rendering", "failed"].includes(retrying.status), retrying.status);
  assert.equal(retrying.ready, false);
  // Meanwhile the form's .docx is there as ever.
  const docx = await call("GET", `/api/templates/${CODE}/versions/1.0/file`, undefined, tokens.one);
  assert.equal(docx.status, 200);
  // The file of an unfinished render is not there.
  assert.equal((await call("GET", `/api/forms/render/${id}/file`, undefined, tokens.one)).status, 409);

  const failed = await pollRender(id, tokens.one, (r) => r.status === "failed", 90);
  assert.equal(failed.attempts, 4);
  assert.match(failed.message, /could not be made/i);
  assert.equal((await pool.query(`SELECT data FROM form_renders WHERE id = $1`, [id])).rows[0].data, null);

  // Asked again after it failed: queued afresh (same render, its tries counted from 0).
  const retry = await call("POST", "/api/forms/render", { code: CODE, version_id: v1.id, data }, tokens.one);
  assert.equal(retry.status, 202, JSON.stringify(retry.body));
  assert.equal(retry.body.render.id, id);
  assert.ok(["queued", "rendering", "retrying"].includes(retry.body.render.status));
});

test("POST /api/forms/render checks its input, its caller and how often it is called", async () => {
  // The server from the last test (a converter that is down) is enough here.
  if (!server) await startServer({ GOTENBERG_URL: `http://127.0.0.1:${await closedPort()}` });
  tokens.one = await signIn("student", "t8-stu1@x.test");
  const post = (body, as = tokens.one) => call("POST", "/api/forms/render", body, as);
  assert.equal((await post({ code: CODE, version_id: "x", data: answers() })).status, 400);
  assert.equal((await post({ code: CODE, version_id: v1.id, data: "not an object" })).status, 400);
  assert.equal((await post({ code: CODE, version_id: v1.id, data: [1, 2] })).status, 400);
  assert.equal((await post({ code: CODE, version_id: v1.id })).status, 400);
  // Too much: more than the cap on the answers.
  const big = await post({ code: CODE, version_id: v1.id, data: answers({ input: { needs_improvement: "x".repeat(70_000) } }) });
  assert.ok([400, 413].includes(big.status), String(big.status));
  // A version of another form, and one never in force.
  const other = (await pool.query(`SELECT v.id FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id WHERE t.code = 'FM-AA-INT-17' AND v.version = '1.0'`)).rows[0];
  const wrong = await post({ code: CODE, version_id: other.id, data: answers() });
  assert.equal(wrong.status, 400, JSON.stringify(wrong.body));
  assert.equal(wrong.body.code, "BAD_TEMPLATE_VERSION");
  assert.equal((await post({ code: "FM-AA-INT-17", version_id: other.id, data: answers() })).body.code, "BAD_TEMPLATE_VERSION", "pending approval: never in force");
  assert.equal((await post({ code: "FM-NOPE", version_id: v1.id, data: answers() })).status, 404);
  // Trainees only, and a render that does not exist is not found.
  assert.equal((await call("POST", "/api/forms/render", { code: CODE, version_id: v1.id, data: answers() }, null)).status, 401);
  assert.equal((await call("GET", "/api/forms/render/999999", undefined, tokens.one)).status, 404);
  assert.equal((await call("GET", "/api/forms/render/abc", undefined, tokens.one)).status, 404);
  // A per-account cap: a script cannot fill the queue.
  let limited = null;
  for (let i = 0; i < pdf.RENDER_RATE_PER_MINUTE + 5 && !limited; i += 1) {
    const r = await post({ code: CODE, version_id: "x", data: {} });
    if (r.status === 429) limited = r;
  }
  assert.ok(limited, "refused after the cap");
  assert.equal(limited.body.code, "TOO_MANY");
});
