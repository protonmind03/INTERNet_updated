// Form template lifecycle: upload, edit, preview, submit, approve, schedule, reject,
// rollback and the publish_due job (Plan A, Task 4; design A §5, §6, §9).
//
// An active Director takes the office's powers from the coordinators while
// api.test.cjs runs beside this file, so the Director, the administrators and
// every template here live in a database of this file's own (migrated fresh,
// dropped at the end). A small app of this file runs the real route handlers
// (routes/templates.ts) on that database; its gate stands in for server.ts's
// requireRole (the role named by the route, an active account, the scope
// resolved). The last tests call the real API on the shared database, with
// accounts the demo seed already has, for what needs no Director.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { after, before, test } = require("node:test");
const express = require("express");
const { Client, Pool } = require("pg");
const { unzipSync, zipSync, strFromU8, strToU8 } = require("fflate");
const { jsonRequest, login, authHeaders, coordinatorEmail, coordinatorPassword, studentEmail, studentPassword } = require("./helpers.cjs");
const { formDocx, p } = require("./fixtures/templates/build-field-fixtures.cjs");
const guardFixtures = require("./fixtures/templates/build-fixtures.cjs");

require("tsx/cjs");
const { resolveScope, withScope } = require("../src/auth/scope.ts");
const { registerTemplateRoutes } = require("../src/routes/templates.ts");
const { publishDue, openRowsPinnedTo, readinessProblems, applyTextPatches, TemplateError } = require("../src/templates/lifecycle.ts");
const { JOB_NAMES } = require("../src/jobs/registry.ts");
const { SAMPLE_RECORDS } = require("../src/forms-core/sample.ts");
const { seedTemplateFiles } = require("../src/templates/seed.ts");

const backendDir = path.join(__dirname, "..");
const seedDir = path.join(backendDir, "seed-templates");
const uploads = path.resolve(process.env.PRIVATE_UPLOAD_DIR || path.join(backendDir, "private-uploads"));
const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

const OWN_DB = `internet_ojt_t4_${process.pid}`;
const adminUrl = new URL(process.env.DATABASE_PUBLIC_URL);
adminUrl.pathname = "/postgres";
const ownUrl = new URL(process.env.DATABASE_PUBLIC_URL);
ownUrl.pathname = `/${OWN_DB}`;

async function onAdmin(text) {
  const client = new Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    await client.query(text);
  } finally {
    await client.end();
  }
}

let pool;
let server;
let base;

const ACCOUNT = {
  coordinator: ["SELECT is_active FROM coordinators WHERE coordinator_id = $1", "faculty"],
  instructor: ["SELECT is_active FROM coordinators WHERE coordinator_id = $1", "faculty"],
  director: ["SELECT is_active FROM directors WHERE director_id = $1", "director"],
  admin: ["SELECT is_active FROM system_admins WHERE admin_id = $1", "admin"],
  student: ["SELECT is_active FROM students WHERE student_id = $1", "student"],
};

/** server.ts requireRole, in short: x-test-as "role|id". */
const gate = (roles) => {
  const allowed = [].concat(roles);
  return async (req, res, next) => {
    try {
      const [role, id] = String(req.get("x-test-as") || "").split("|");
      if (!allowed.includes(role)) return res.status(403).json({ message: `${allowed.join(" or ")} access only.` });
      const [sql, accountKind] = ACCOUNT[role];
      const found = await pool.query(sql, [id]);
      if (!found.rows[0]?.is_active) return res.status(403).json({ message: "This account is unavailable or its session has expired." });
      const tokenRole = role === "instructor" ? "coordinator" : role;
      req.auth = { role: tokenRole, id, activeRole: role, accountKind };
      const scope = await resolveScope(pool, req.auth);
      return withScope(scope, () => next());
    } catch (error) {
      return next(error);
    }
  };
};

before(async () => {
  await onAdmin(`DROP DATABASE IF EXISTS "${OWN_DB}" WITH (FORCE)`);
  await onAdmin(`CREATE DATABASE "${OWN_DB}"`);
  const migrate = spawnSync("npm run -s db:migrate", {
    cwd: backendDir,
    env: { ...process.env, DATABASE_PUBLIC_URL: ownUrl.toString() },
    shell: true,
    encoding: "utf8",
  });
  assert.equal(migrate.status, 0, migrate.stderr);
  pool = new Pool({ connectionString: ownUrl.toString(), max: 10 });
  await pool.query(
    `INSERT INTO directors (director_id, email, password, name, is_active, must_change_password) VALUES ('T4-DIR', 't4-dir@x.test', 'x', 'Made Up Director', FALSE, FALSE);
     INSERT INTO system_admins (admin_id, email, password, name, must_change_password) VALUES
       ('T4-ADM-1', 't4-adm1@x.test', 'x', 'Made Up Admin One', FALSE), ('T4-ADM-2', 't4-adm2@x.test', 'x', 'Made Up Admin Two', FALSE),
       ('T4-ADM-3', 't4-adm3@x.test', 'x', 'Made Up Admin Three', FALSE);
     INSERT INTO coordinators (coordinator_id, email, password, name) VALUES ('T4-CO-AC', 't4-co@x.test', 'x', 'Made Up Coordinator');
     INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, reason) VALUES ('faculty', 'T4-CO-AC', 'coordinator', 'campus', 1, 'Task 4 test');
     INSERT INTO students (student_id, email, password, name, campus_id) VALUES ('T4-STU-1', 't4-stu@x.test', 'x', 'Realname Persona Delacruz', 1);`
  );
  const app = express();
  app.use(express.json());
  registerTemplateRoutes(app, { pool, requireRole: gate });
  app.use((error, _req, res, _next) => res.status(error.status && error.expose ? error.status : 500).json({ message: error.message }));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
  if (pool) await pool.end();
  await onAdmin(`DROP DATABASE IF EXISTS "${OWN_DB}" WITH (FORCE)`);
});

// ---------------------------------------------------------------- helpers

const DIRECTOR = "director|T4-DIR";
const ADMIN_1 = "admin|T4-ADM-1";
const ADMIN_2 = "admin|T4-ADM-2";
const ADMIN_3 = "admin|T4-ADM-3";
const COORDINATOR = "coordinator|T4-CO-AC";

async function call(as, method, route, body) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { "x-test-as": as, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const type = response.headers.get("content-type") || "";
  const payload = type.includes("json") ? await response.json() : Buffer.from(await response.arrayBuffer());
  return { status: response.status, body: payload, headers: response.headers };
}

async function upload(as, code, bytes, { filename = "form.docx", summary = "Task 4 test upload", version } = {}) {
  const form = new FormData();
  form.append("file", new Blob([bytes]), filename);
  if (summary !== undefined) form.append("change_summary", summary);
  if (version) form.append("version", version);
  const response = await fetch(`${base}/api/templates/${code}/versions`, { method: "POST", headers: { "x-test-as": as }, body: form });
  return { status: response.status, body: await response.json() };
}

const setDirector = (active) => pool.query(`UPDATE directors SET is_active = $1 WHERE director_id = 'T4-DIR'`, [active]);
const versionRow = async (code, version) =>
  (
    await pool.query(
      `SELECT v.*, to_char(v.purge_after, 'YYYY-MM-DD') AS purge_day FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id WHERE t.code = $1 AND v.version = $2`,
      [code, version]
    )
  ).rows[0];
const audits = async (versionId) =>
  (
    await pool.query(`SELECT action, actor_role, actor_id, details FROM audit_log WHERE entity_type = 'form_template_version' AND entity_id = $1 ORDER BY id`, [
      String(versionId),
    ])
  ).rows;
const auditCount = async () => (await pool.query(`SELECT COUNT(*)::int AS n FROM audit_log WHERE entity_type = 'form_template_version'`)).rows[0].n;

let codes = 0;
async function newTemplate(campusId = null) {
  codes += 1;
  const code = `A-FX-T4-${codes}`;
  await pool.query(`INSERT INTO form_templates (code, title, audience, campus_id) VALUES ($1, 'Task 4 test form', '{student}', $2)`, [code, campusId]);
  return code;
}

const FORM_V1 = () =>
  formDocx({ body: [p("Name of Trainee: ", "{{student.name}}"), p("Company: ", "{{company.name}}"), p("Date: ", "{{input.date}}")] });

const publishText = (code, version) => `PUBLISH ${code} v${version}`;
const REASON = "Checked against the PSU original.";

/** A template whose v1.0 (FORM_V1) is published by the Director. */
async function publishedTemplate(campusId = null, bytes = FORM_V1()) {
  const code = await newTemplate(campusId);
  assert.equal((await upload(ADMIN_1, code, bytes, { version: "1.0" })).status, 201);
  assert.equal((await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/submit`, {})).status, 200);
  await setDirector(true);
  const approved = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/approve`, { confirm_text: publishText(code, "1.0"), reason: REASON });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  return code;
}

/** A pending v1.1 of `code` with "{{company.name}}" changed to "{{company.address}}" text-wise (a new field, nothing removed). */
async function pendingEdit(code, from = "1.0", patches = [{ find: "Date: ", replace: "Date of report: " }]) {
  const edited = await call(ADMIN_1, "POST", `/api/templates/${code}/versions/${from}/edit`, { text_patches: patches, change_summary: "Reworded a label" });
  assert.equal(edited.status, 201, JSON.stringify(edited.body));
  const version = edited.body.version.version;
  const submitted = await call(ADMIN_1, "POST", `/api/templates/${code}/versions/${version}/submit`, {});
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  return version;
}

// ---------------------------------------------------------------- upload, edit


/**
 * A weekly report pinned to one of this file's test templates. The database lets a
 * journal be pinned only to a version of FM-AA-INT-19 (migration 101, Task 7), so the
 * row stands in for a pinned open row by passing the pin trigger, in its own transaction.
 */
async function insertPinned(text, params) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(text, params);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

test("upload: a .docx becomes a draft with its fields, stored under a random key; the name and bad files are refused", async () => {
  await setDirector(false);
  const code = await newTemplate();
  const made = await upload(ADMIN_1, code, FORM_V1(), { filename: "My Form.DOCX" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.version.status, "draft");
  assert.equal(made.body.version.version, "1.0", "the first version");
  assert.equal(made.body.version.source_key, undefined, "the store key is never shown");
  assert.deepEqual(
    made.body.version.field_schema.map((f) => f.name),
    ["student.name", "company.name", "input.date"]
  );
  const row = await versionRow(code, "1.0");
  assert.match(row.source_key, /^\d+-[a-f0-9]{12}\.docx$/, "random key; the file name is discarded");
  assert.equal(sha(fs.readFileSync(path.join(uploads, row.source_key))), row.sha256);
  assert.equal(row.uploaded_by_id, "T4-ADM-1");

  const notDocx = await upload(ADMIN_1, code, FORM_V1(), { filename: "form.docm" });
  assert.equal(notDocx.status, 422);
  assert.equal(notDocx.body.reason, "not_docx");
  const macro = await upload(ADMIN_1, code, guardFixtures.upperVbaProject());
  assert.equal(macro.status, 422);
  assert.equal(macro.body.reason, "macro");
  assert.equal((await upload(ADMIN_1, code, FORM_V1(), { version: "1.0" })).status, 409, "version 1.0 exists");
  assert.equal((await upload(ADMIN_1, code, FORM_V1(), { summary: "" })).status, 400, "a change summary is required");
  assert.equal((await upload(ADMIN_1, "NO-SUCH-FORM", FORM_V1())).status, 404);
  assert.equal((await upload(DIRECTOR, code, FORM_V1())).status, 403, "only the administrator uploads");
});

test("upload: the virus scan, when on, fails closed", async () => {
  const code = await newTemplate();
  const old = process.env.TEMPLATE_AV_SCAN;
  const oldPath = process.env.PATH;
  process.env.TEMPLATE_AV_SCAN = "on";
  process.env.PATH = ""; // no clamdscan to run
  try {
    const refused = await upload(ADMIN_1, code, FORM_V1());
    assert.equal(refused.status, 422);
    assert.equal(refused.body.reason, "virus");
  } finally {
    process.env.PATH = oldPath;
    if (old === undefined) delete process.env.TEMPLATE_AV_SCAN;
    else process.env.TEMPLATE_AV_SCAN = old;
  }
  assert.equal((await versionRow(code, "1.0")) ?? null, null, "nothing stored");
});

test("upload: the stored copy drops the local attachedTemplate link; its sha256 is the stored bytes'", async () => {
  const code = await newTemplate();
  const original = fs.readFileSync(path.join(seedDir, "FM-AA-INT-01.docx"));
  assert.match(strFromU8(unzipSync(original)["word/_rels/settings.xml.rels"]), /attachedTemplate/, "the official form carries one");
  const made = await upload(ADMIN_1, code, original);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const row = await versionRow(code, "1.0");
  const stored = fs.readFileSync(path.join(uploads, row.source_key));
  const entries = unzipSync(stored);
  assert.doesNotMatch(strFromU8(entries["word/_rels/settings.xml.rels"]), /attachedTemplate/);
  assert.doesNotMatch(strFromU8(entries["word/settings.xml"]), /attachedTemplate/);
  assert.equal(row.sha256, sha(stored));
  assert.notEqual(row.sha256, sha(original));
  assert.equal(row.size_bytes, stored.length);
  // Everything else is there, and the fields are those of the official form.
  assert.deepEqual(Object.keys(entries).sort(), Object.keys(unzipSync(original)).sort());
  const seeded = require("../src/templates/fields").parseFields(original);
  assert.deepEqual(row.field_schema, seeded);
});

test("edit: text and field changes make a new draft and never change the version edited", async () => {
  const code = await newTemplate();
  await upload(ADMIN_1, code, FORM_V1());
  const before = await versionRow(code, "1.0");
  const edited = await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/edit`, {
    text_patches: [{ find: "Company: ", replace: "Agency: " }, { find: "{{input.date}}", replace: "{{input.date}} {{deployment.required_hours}}" }],
    schema_patch: { "student.name": { label: "Trainee", required: true } },
    change_summary: "Agency wording and required hours",
  });
  assert.equal(edited.status, 201, JSON.stringify(edited.body));
  assert.equal(edited.body.version.version, "1.1");
  assert.equal(edited.body.version.status, "draft");
  const fields = edited.body.version.field_schema;
  assert.ok(fields.some((f) => f.name === "deployment.required_hours"), "a new placeholder becomes a field");
  assert.deepEqual(
    { label: fields[0].label, required: fields[0].required },
    { label: "Trainee", required: true }
  );
  const after = await versionRow(code, "1.0");
  assert.equal(after.sha256, before.sha256, "the version edited is unchanged");
  const text = require("./helpers-docx.cjs").documentTexts(fs.readFileSync(path.join(uploads, (await versionRow(code, "1.1")).source_key))).join(" ");
  assert.match(text, /Agency: /);
  assert.doesNotMatch(text, /Company: /);

  const missing = await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/edit`, { text_patches: [{ find: "Nowhere", replace: "x" }], change_summary: "x" });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, "TEXT_NOT_FOUND");
  const unknownField = await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/edit`, { schema_patch: { "no.such": { label: "x" } }, change_summary: "x" });
  assert.equal(unknownField.status, 400);
  assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/edit`, { text_patches: [{ find: "Company", replace: "x" }], change_summary: "x" })).status, 403);
});

// ---------------------------------------------------------------- preview

test("preview fills only fixture data and lists unknown sources", async () => {
  await setDirector(true); // the Director previews too (an inactive account is refused at the gate)
  const code = await newTemplate();
  const bytes = formDocx({ body: [p("Name of Trainee: ", "{{student.name}}"), p("Company: ", "{{company.name}}"), p("Secret: ", "{{mystery.thing}}")] });
  assert.equal((await upload(ADMIN_1, code, bytes)).status, 201);
  const preview = await call(ADMIN_1, "GET", `/api/templates/${code}/versions/1.0/preview`);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.sample, true);
  assert.deepEqual(preview.body.unknown_sources, ["mystery.thing"]);
  assert.match(preview.body.html, new RegExp(SAMPLE_RECORDS.student.name.replace(/[.,]/g, "\\$&")));
  assert.match(preview.body.html, /Sample Company \(preview only\)/);
  // The database's real trainee never appears.
  assert.doesNotMatch(preview.body.html, /Realname|Persona|Delacruz/);
  assert.doesNotMatch(preview.body.html, /\{\{/);

  const docx = await call(DIRECTOR, "GET", `/api/templates/${code}/versions/1.0/preview?format=docx`);
  assert.equal(docx.status, 200);
  assert.match(docx.headers.get("content-type"), /wordprocessingml/);
  const text = require("./helpers-docx.cjs").documentTexts(docx.body).join(" ");
  assert.match(text, /SAMPLE, Trainee P\./);
  assert.doesNotMatch(text, /Realname/);
  assert.equal((await call(COORDINATOR, "GET", `/api/templates/${code}/versions/1.0/preview`)).status, 403);

  // A field the app cannot fill blocks sending it for approval.
  const submit = await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/submit`, {});
  assert.equal(submit.status, 422);
  assert.equal(submit.body.code, "NOT_READY");
});

// ---------------------------------------------------------------- approval rules (D-03)

test("uploader cannot approve (403)", async () => {
  await setDirector(false);
  const code = await newTemplate();
  await upload(ADMIN_1, code, FORM_V1());
  await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/submit`, {});
  const own = await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/approve`, { confirm_text: publishText(code, "1.0"), reason: REASON });
  assert.equal(own.status, 403);
  assert.equal(own.body.code, "OWN_UPLOAD");
  assert.equal((await versionRow(code, "1.0")).status, "pending_approval");
  // Nor reject, schedule or roll back their own.
  assert.equal((await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/reject`, { reason: REASON })).status, 403);
});

test("coordinator cannot approve (403)", async () => {
  const code = await newTemplate();
  await upload(ADMIN_1, code, FORM_V1());
  await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/submit`, {});
  for (const route of ["approve", "schedule", "reject", "rollback", "submit"]) {
    const answer = await call(COORDINATOR, "POST", `/api/templates/${code}/versions/1.0/${route}`, { confirm_text: publishText(code, "1.0"), reason: REASON });
    assert.equal(answer.status, 403, route);
  }
});

test("director approves with exact typed text", async () => {
  await setDirector(true);
  const code = await newTemplate();
  await upload(ADMIN_1, code, FORM_V1());
  await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/submit`, {});
  const approved = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/approve`, { confirm_text: `PUBLISH ${code} v1.0`, reason: REASON });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const row = await versionRow(code, "1.0");
  assert.equal(row.status, "published");
  assert.equal(row.approved_by_kind, "director");
  assert.equal(row.approved_by_id, "T4-DIR");
  assert.equal(row.approval_fallback, false);
  assert.equal(row.approval_reason, REASON);
  assert.ok(row.published_at);
});

test("wrong typed text → 400", async () => {
  await setDirector(true);
  const code = await newTemplate();
  await upload(ADMIN_1, code, FORM_V1());
  await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/submit`, {});
  for (const typed of [`publish ${code} v1.0`, `PUBLISH ${code} 1.0`, `PUBLISH ${code} v1.0 `, `PUBLISH ${code} v1.1`, "", undefined]) {
    const answer = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/approve`, { confirm_text: typed, reason: REASON });
    assert.equal(answer.status, 400, String(typed));
    assert.equal(answer.body.code, "CONFIRMATION_MISMATCH");
    assert.equal(answer.body.expected, `PUBLISH ${code} v1.0`);
  }
  const shortReason = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/approve`, { confirm_text: publishText(code, "1.0"), reason: "ok fine" });
  assert.equal(shortReason.status, 400);
  assert.equal(shortReason.body.code, "REASON_REQUIRED");
  assert.equal((await versionRow(code, "1.0")).status, "pending_approval");
});

test("admin approves only when no director is active and it is flagged", async () => {
  const code = await newTemplate();
  await upload(ADMIN_1, code, FORM_V1());
  await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/submit`, {});
  await setDirector(true);
  const body = { confirm_text: publishText(code, "1.0"), reason: REASON };
  const refused = await call(ADMIN_2, "POST", `/api/templates/${code}/versions/1.0/approve`, body);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, "DIRECTOR_APPROVES");
  await setDirector(false);
  const fallback = await call(ADMIN_2, "POST", `/api/templates/${code}/versions/1.0/approve`, body);
  assert.equal(fallback.status, 200, JSON.stringify(fallback.body));
  const row = await versionRow(code, "1.0");
  assert.equal(row.status, "published");
  assert.equal(row.approval_fallback, true);
  assert.equal(row.approved_by_kind, "admin");
  assert.equal(row.approved_by_id, "T4-ADM-2");
  const approve = (await audits(row.id)).find((a) => a.action === "template.approve");
  assert.equal(approve.details.approval_fallback, true);
});

test("approve refuses a version with no stored file (the seeder has not run)", async () => {
  await setDirector(true);
  // This database was migrated but no server started here: the seeded forms have no file yet.
  const seeded = await versionRow("FM-AA-INT-05", "1.0");
  assert.equal(seeded.source_key, null);
  assert.equal(seeded.status, "pending_approval");
  const answer = await call(DIRECTOR, "POST", `/api/templates/FM-AA-INT-05/versions/1.0/approve`, { confirm_text: "PUBLISH FM-AA-INT-05 v1.0", reason: REASON });
  assert.equal(answer.status, 422);
  assert.equal(answer.body.code, "NOT_READY");
  assert.equal((await versionRow("FM-AA-INT-05", "1.0")).status, "pending_approval");

  // The file alone decides it: fields read, but no source_key / sha256 (the seed window).
  const code = await newTemplate();
  const id = (
    await pool.query(
      `INSERT INTO form_template_versions (template_id, version, status, field_schema, change_summary, submitted_at)
       SELECT id, '1.0', 'pending_approval', '[]'::jsonb, 'seed window', NOW() FROM form_templates WHERE code = $1 RETURNING id`,
      [code]
    )
  ).rows[0].id;
  const noFile = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/approve`, { confirm_text: publishText(code, "1.0"), reason: REASON });
  assert.equal(noFile.status, 422, JSON.stringify(noFile.body));
  assert.equal(noFile.body.code, "NOT_READY");
  assert.deepEqual(noFile.body.problems, ["The version has no stored file yet."]);
  // A file but no sha256 is no file either.
  assert.ok(readinessProblems({ source_key: "x.docx", sha256: null, field_schema: [] }).includes("The version has no stored file yet."));
  assert.equal((await pool.query(`SELECT status FROM form_template_versions WHERE id = $1`, [id])).rows[0].status, "pending_approval");
});

// ---------------------------------------------------------------- publishing

test("publish archives the previous version", async () => {
  const code = await publishedTemplate();
  const v11 = await pendingEdit(code);
  const approved = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v11}/approve`, { confirm_text: publishText(code, v11), reason: REASON });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const old = await versionRow(code, "1.0");
  const current = await versionRow(code, v11);
  assert.equal(current.status, "published");
  assert.equal(old.status, "archived");
  assert.ok(old.archived_at);
  // The Manila date of archiving + 30 (T5 M3): UTC + 8 hours, whatever the test machine's clock zone.
  const expected = new Date(Date.now() + 8 * 3600e3 + 30 * 86400e3).toISOString().slice(0, 10);
  assert.equal(old.purge_day, expected, "kept 30 days (template_retention_days)");
  const published = (await pool.query(`SELECT COUNT(*)::int AS n FROM form_template_versions WHERE template_id = $1 AND status = 'published'`, [current.template_id])).rows[0].n;
  assert.equal(published, 1);
});

test("concurrent publish → one published, other 409", async () => {
  const code = await publishedTemplate();
  // Two versions sent for approval against v1.0, approved at the same moment.
  const a = await pendingEdit(code, "1.0", [{ find: "Date: ", replace: "When: " }]);
  const b = await pendingEdit(code, "1.0", [{ find: "Date: ", replace: "Day: " }]);
  const answers = await Promise.all(
    [a, b].map((v) => call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/approve`, { confirm_text: publishText(code, v), reason: REASON }))
  );
  assert.deepEqual(answers.map((x) => x.status).sort(), [200, 409], JSON.stringify(answers.map((x) => x.body)));
  const rows = (await pool.query(`SELECT v.version, v.status FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id WHERE t.code = $1`, [code])).rows;
  assert.equal(rows.filter((r) => r.status === "published").length, 1);

  // The same version approved twice at once (two tabs, two clicks).
  const c = await pendingEdit(code, "1.0", [{ find: "Company: ", replace: "Agency: " }]);
  // c was sent against the version in force now, so it can be approved.
  const twice = await Promise.all(
    [1, 2].map(() => call(DIRECTOR, "POST", `/api/templates/${code}/versions/${c}/approve`, { confirm_text: publishText(code, c), reason: REASON }))
  );
  assert.deepEqual(twice.map((x) => x.status).sort(), [200, 409]);
  const after = (await pool.query(`SELECT COUNT(*)::int AS n FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id WHERE t.code = $1 AND v.status = 'published'`, [code])).rows[0].n;
  assert.equal(after, 1);
});

test("effective date in the past publishes now", async () => {
  await setDirector(true);
  const code = await newTemplate();
  await upload(ADMIN_1, code, FORM_V1());
  await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/submit`, { effective_at: new Date(Date.now() - 3 * 86400e3).toISOString() });
  const approved = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/approve`, { confirm_text: publishText(code, "1.0"), reason: REASON });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.version.status, "published");
  // And one given at approval time.
  const code2 = await newTemplate();
  await upload(ADMIN_1, code2, FORM_V1());
  await call(ADMIN_1, "POST", `/api/templates/${code2}/versions/1.0/submit`, {});
  const past = await call(DIRECTOR, "POST", `/api/templates/${code2}/versions/1.0/approve`, {
    confirm_text: publishText(code2, "1.0"),
    reason: REASON,
    effective_at: "2020-01-01T00:00:00Z",
  });
  assert.equal(past.status, 200);
  assert.equal((await versionRow(code2, "1.0")).status, "published");
});

test("scheduled version publishes when due", async () => {
  const code = await publishedTemplate();
  const v = await pendingEdit(code);
  const later = new Date(Date.now() + 3600e3).toISOString();
  const approved = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/approve`, { confirm_text: publishText(code, v), reason: REASON, effective_at: later });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.version.status, "pending_approval");
  assert.equal(approved.body.version.scheduled, true);
  const row = await versionRow(code, v);
  assert.ok(row.approved_at);

  let result = await publishDue(pool);
  assert.ok(!result.published.includes(row.id), "not before its date");
  assert.equal((await versionRow(code, v)).status, "pending_approval");

  await pool.query(`UPDATE form_template_versions SET effective_at = NOW() - interval '1 second' WHERE id = $1`, [row.id]);
  result = await publishDue(pool);
  assert.ok(result.published.includes(row.id), JSON.stringify(result));
  assert.equal((await versionRow(code, v)).status, "published");
  assert.equal((await versionRow(code, "1.0")).status, "archived");
  const publish = (await audits(row.id)).find((a) => a.action === "template.publish");
  assert.equal(publish.details.scheduled, true);
  assert.equal(publish.actor_role, "director", "published in the approver's name");
  // Run again: nothing left to do.
  assert.deepEqual((await publishDue(pool)).published.filter((id) => id === row.id), []);
  assert.ok(JOB_NAMES.includes("templates.publish_due"));
});

test("schedule: a date for a waiting version, and a new date (past: now) for an approved one", async () => {
  const code = await publishedTemplate();
  const v = await pendingEdit(code);
  const noDate = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/schedule`, { confirm_text: publishText(code, v), reason: REASON });
  assert.equal(noDate.status, 400);
  const scheduled = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/schedule`, {
    confirm_text: publishText(code, v),
    reason: REASON,
    effective_at: new Date(Date.now() + 7 * 86400e3).toISOString(),
  });
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  assert.equal(scheduled.body.version.scheduled, true);
  // approve again is refused; schedule moves the date, and a past date publishes now.
  assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/approve`, { confirm_text: publishText(code, v), reason: REASON })).status, 409);
  const now = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/schedule`, {
    confirm_text: publishText(code, v),
    reason: REASON,
    effective_at: new Date(Date.now() - 60e3).toISOString(),
  });
  assert.equal(now.status, 200);
  assert.equal((await versionRow(code, v)).status, "published");
});

test("reject: back to draft with a reason; it can be sent again", async () => {
  await setDirector(true);
  const code = await newTemplate();
  await upload(ADMIN_1, code, FORM_V1());
  await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/submit`, {});
  assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/reject`, { reason: "short" })).status, 400);
  const rejected = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/reject`, { reason: "The revision date is wrong." });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal(rejected.body.version.status, "draft");
  assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/reject`, { reason: "The revision date is wrong." })).status, 409, "a draft is not awaiting approval");
  assert.equal((await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/submit`, {})).status, 200);
});

test("removed field in use blocks publish without mapping", async () => {
  const code = await publishedTemplate();
  const v1 = await versionRow(code, "1.0");
  // v1.1 drops {{student.name}}.
  const v = await pendingEdit(code, "1.0", [{ find: "{{student.name}}", replace: "" }]);
  const diff = await call(DIRECTOR, "GET", `/api/templates/${code}/versions/${v}/diff`);
  assert.equal(diff.status, 200);
  assert.deepEqual(diff.body.report.fieldsRemoved, ["student.name"]);
  assert.ok(diff.body.lines.some((line) => /Removed field: \{\{student\.name\}\}/.test(line)), diff.body.lines.join(" | "));
  assert.equal(diff.body.publishBlock.blocked, false, "nothing is in use yet");

  // A weekly report pinned to v1.0, sent back to the trainee: still being filled.
  await insertPinned(
    `INSERT INTO journals (student_id, week_start, activities, learnings, status, template_version_id) VALUES ('T4-STU-1', '2026-01-05', 'a', 'b', 'Returned', $1)`,
    [v1.id]
  );
  assert.deepEqual(await openRowsPinnedTo(pool, v1.id), { journals: 1 });
  const before = await auditCount();
  const blocked = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/approve`, { confirm_text: publishText(code, v), reason: REASON });
  assert.equal(blocked.status, 422, JSON.stringify(blocked.body));
  assert.equal(blocked.body.code, "FIELDS_IN_USE");
  assert.deepEqual(blocked.body.fields, ["student.name"]);
  assert.deepEqual(blocked.body.openRows, { journals: 1 });
  assert.equal(await auditCount(), before, "a refused approval writes nothing");
  assert.equal((await versionRow(code, "1.0")).status, "published");

  // Sent back, mapped, sent again: now it publishes.
  assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/reject`, { reason: "Map the trainee's name first." })).status, 200);
  const badMap = await call(ADMIN_1, "POST", `/api/templates/${code}/versions/${v}/submit`, { mappings: [{ from: "company.name", to: null }] });
  assert.equal(badMap.status, 400, "only a removed or renamed field is mapped");
  const mapped = await call(ADMIN_1, "POST", `/api/templates/${code}/versions/${v}/submit`, { mappings: [{ from: "student.name", to: null }] });
  assert.equal(mapped.status, 200, JSON.stringify(mapped.body));
  const approved = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/approve`, { confirm_text: publishText(code, v), reason: REASON });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  await pool.query(`DELETE FROM journals WHERE student_id = 'T4-STU-1'`);
});

test("a guessed rename counts as removed: it blocks publish until a mapping confirms it", async () => {
  const code = await publishedTemplate();
  const v1 = await versionRow(code, "1.0");
  // Same label ("Company"), new name: the diff guesses a rename company.name -> company.head.
  const v = await pendingEdit(code, "1.0", [{ find: "{{company.name}}", replace: "{{company.head}}" }]);
  const diff = await call(DIRECTOR, "GET", `/api/templates/${code}/versions/${v}/diff`);
  assert.deepEqual(diff.body.report.fieldsRenamed.map((r) => [r.from, r.to]), [["company.name", "company.head"]]);
  assert.deepEqual(diff.body.report.fieldsRemoved, [], "the diff itself calls it a rename");
  await insertPinned(
    `INSERT INTO journals (student_id, week_start, activities, learnings, status, template_version_id) VALUES ('T4-STU-1', '2026-02-02', 'a', 'b', 'Returned', $1)`,
    [v1.id]
  );
  try {
    const blocked = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/approve`, { confirm_text: publishText(code, v), reason: REASON });
    assert.equal(blocked.status, 422, JSON.stringify(blocked.body));
    assert.equal(blocked.body.code, "FIELDS_IN_USE");
    assert.deepEqual(blocked.body.fields, ["company.name"]);
    assert.equal((await versionRow(code, "1.0")).status, "published");
    // Confirmed by a mapping: it publishes.
    assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/reject`, { reason: "Confirm the rename, please." })).status, 200);
    const badTarget = await call(ADMIN_1, "POST", `/api/templates/${code}/versions/${v}/submit`, { mappings: [{ from: "company.name", to: "company.nowhere" }] });
    assert.equal(badTarget.status, 400, "the mapping's target must be a field of the new version");
    assert.equal((await call(ADMIN_1, "POST", `/api/templates/${code}/versions/${v}/submit`, { mappings: [{ from: "company.name", to: "company.head" }] })).status, 200);
    const approved = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/approve`, { confirm_text: publishText(code, v), reason: REASON });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal((await versionRow(code, v)).status, "published");
  } finally {
    await pool.query(`DELETE FROM journals WHERE student_id = 'T4-STU-1'`);
  }
});

test("a tag the app cannot fill (raw XML) is refused at submit and at approval", async () => {
  await setDirector(true);
  const code = await newTemplate();
  const bytes = formDocx({ body: [p("Name of Trainee: ", "{{student.name}}"), p("Body: ", "{{@student.name}}")] });
  assert.equal((await upload(ADMIN_1, code, bytes)).status, 201);
  const row = await versionRow(code, "1.0");
  assert.ok(row.field_schema.some((f) => f.unsupportedTag === true), JSON.stringify(row.field_schema));
  const submit = await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/submit`, {});
  assert.equal(submit.status, 422);
  assert.equal(submit.body.code, "NOT_READY");
  // Even if it got to the approver some other way, approval refuses it.
  await pool.query(`UPDATE form_template_versions SET status = 'pending_approval', submitted_at = NOW() WHERE id = $1`, [row.id]);
  const approve = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/approve`, { confirm_text: publishText(code, "1.0"), reason: REASON });
  assert.equal(approve.status, 422, JSON.stringify(approve.body));
  assert.equal(approve.body.code, "NOT_READY");
  assert.equal((await versionRow(code, "1.0")).status, "pending_approval");
  // The parser flags a raw tag as an unknown source too; the unsupported-tag rule stands on its own.
  assert.deepEqual(readinessProblems({ source_key: "x.docx", sha256: "a".repeat(64), field_schema: [{ name: "student.name", source: "student.name", unsupportedTag: true }] }), [
    "{{student.name}} is a tag the app cannot fill.",
  ]);
});

test("a version sent before another was published must be sent again (409)", async () => {
  const code = await publishedTemplate();
  const a = await pendingEdit(code, "1.0", [{ find: "Date: ", replace: "When: " }]);
  const b = await pendingEdit(code, "1.0", [{ find: "Date: ", replace: "Day: " }]);
  assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${a}/approve`, { confirm_text: publishText(code, a), reason: REASON })).status, 200);
  const stale = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${b}/approve`, { confirm_text: publishText(code, b), reason: REASON });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "STALE");
  await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${b}/reject`, { reason: "Send it again, please." });
  await call(ADMIN_1, "POST", `/api/templates/${code}/versions/${b}/submit`, {});
  assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${b}/approve`, { confirm_text: publishText(code, b), reason: REASON })).status, 200);
});

test("rollback re-publishes the previous version and is audited", async () => {
  const code = await publishedTemplate();
  const v = await pendingEdit(code);
  await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/approve`, { confirm_text: publishText(code, v), reason: REASON });
  const wrong = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/rollback`, { confirm_text: `PUBLISH ${code} v1.0`, reason: REASON });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.expected, `ROLLBACK ${code} v1.0`);
  assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/rollback`, { confirm_text: `ROLLBACK ${code} v${v}`, reason: REASON })).status, 409, "only an archived version");
  const rolled = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/rollback`, { confirm_text: `ROLLBACK ${code} v1.0`, reason: "The new label confused trainees." });
  assert.equal(rolled.status, 200, JSON.stringify(rolled.body));
  const v10 = await versionRow(code, "1.0");
  assert.equal(v10.status, "published");
  assert.equal(v10.purge_after, null, "no longer scheduled for deletion");
  assert.equal((await versionRow(code, v)).status, "archived");
  const trail = (await audits(v10.id)).map((a) => a.action);
  assert.deepEqual(trail.slice(-2), ["template.rollback", "template.publish"]);
  const rollbackRow = (await audits(v10.id)).find((a) => a.action === "template.rollback");
  assert.equal(rollbackRow.actor_id, "T4-DIR");
  assert.equal(rollbackRow.details.from_version, v);
  assert.equal(rollbackRow.details.reason, "The new label confused trainees.");
  assert.ok((await audits((await versionRow(code, v)).id)).some((a) => a.action === "template.archive"));
});

test("every transition writes audit_log, in its own transaction", async () => {
  const code = await publishedTemplate();
  const v1 = await versionRow(code, "1.0");
  const v = await pendingEdit(code);
  await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/reject`, { reason: "Not this week, thanks." });
  await call(ADMIN_1, "POST", `/api/templates/${code}/versions/${v}/submit`, {});
  await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/schedule`, {
    confirm_text: publishText(code, v),
    reason: REASON,
    effective_at: new Date(Date.now() - 1000).toISOString(),
  });
  await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/rollback`, { confirm_text: `ROLLBACK ${code} v1.0`, reason: REASON });
  const vRow = await versionRow(code, v);
  const actions = [...(await audits(v1.id)), ...(await audits(vRow.id))].map((a) => a.action);
  for (const action of [
    "template.upload",
    "template.edit",
    "template.submit",
    "template.approve",
    "template.reject",
    "template.schedule",
    "template.publish",
    "template.archive",
    "template.rollback",
  ]) {
    assert.ok(actions.includes(action), `${action} in ${actions.join(", ")}`);
  }
  const uploadRow = (await audits(v1.id)).find((a) => a.action === "template.upload");
  assert.equal(uploadRow.actor_role, "admin");
  assert.equal(uploadRow.details.sha256, v1.sha256);
  assert.equal(uploadRow.details.virus_scan, "skipped", "TEMPLATE_AV_SCAN is off");
  // A refused transition leaves no trace.
  const before = await auditCount();
  assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/approve`, { confirm_text: publishText(code, v), reason: REASON })).status, 409);
  assert.equal((await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/submit`, {})).status, 409);
  assert.equal(await auditCount(), before);
});

// ---------------------------------------------------------------- review fix round 1 (I1-I4, M3)

test("a seeded version is never approved under the admin fallback: only the Director (I1)", async () => {
  await setDirector(false);
  const seeded = await versionRow("FM-AA-INT-05", "1.0");
  assert.equal(seeded.uploaded_by_kind, "system");
  const answer = await call(ADMIN_1, "POST", `/api/templates/FM-AA-INT-05/versions/1.0/approve`, { confirm_text: "PUBLISH FM-AA-INT-05 v1.0", reason: REASON });
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(answer.body.code, "DIRECTOR_APPROVES_SEED");
  // Nor a draft edited from it by a person: the seed is still most of its content.
  const code = await newTemplate();
  const seedId = (
    await pool.query(
      `INSERT INTO form_template_versions (template_id, version, status, change_summary, uploaded_by_kind, uploaded_by_id) SELECT id, '1.0', 'draft', 'seed', 'system', 'migration-102' FROM form_templates WHERE code = $1 RETURNING id`,
      [code]
    )
  ).rows[0].id;
  assert.equal((await upload(ADMIN_2, code, FORM_V1(), { version: "1.1" })).status, 201);
  // As if made by the in-system edit of the seed.
  await pool.query(`UPDATE form_template_versions SET edited_from = $1 WHERE id = $2`, [seedId, (await versionRow(code, "1.1")).id]);
  assert.equal((await call(ADMIN_2, "POST", `/api/templates/${code}/versions/1.1/submit`, {})).status, 200);
  const chained = await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.1/approve`, { confirm_text: publishText(code, "1.1"), reason: REASON });
  assert.equal(chained.status, 403);
  assert.equal(chained.body.code, "DIRECTOR_APPROVES_SEED");
  await setDirector(true);
  const director = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.1/approve`, { confirm_text: publishText(code, "1.1"), reason: REASON });
  assert.equal(director.status, 200, JSON.stringify(director.body));
});

test("A uploads, B edits, A cannot approve: every maker of the unpublished chain is refused (I2)", async () => {
  await setDirector(false);
  const code = await newTemplate();
  assert.equal((await upload(ADMIN_1, code, FORM_V1())).status, 201);
  const edited = await call(ADMIN_2, "POST", `/api/templates/${code}/versions/1.0/edit`, { text_patches: [{ find: "Date: ", replace: "When: " }], change_summary: "A typo" });
  assert.equal(edited.status, 201, JSON.stringify(edited.body));
  assert.equal(edited.body.version.edited_from, (await versionRow(code, "1.0")).id, "the edit names its source");
  assert.equal((await call(ADMIN_2, "POST", `/api/templates/${code}/versions/1.1/submit`, {})).status, 200);
  const body = { confirm_text: publishText(code, "1.1"), reason: REASON };
  const byA = await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.1/approve`, body);
  assert.equal(byA.status, 403, JSON.stringify(byA.body));
  assert.equal(byA.body.code, "OWN_UPLOAD", "A uploaded the draft B edited");
  assert.equal((await call(ADMIN_2, "POST", `/api/templates/${code}/versions/1.1/approve`, body)).body.code, "OWN_UPLOAD");
  const byC = await call(ADMIN_3, "POST", `/api/templates/${code}/versions/1.1/approve`, body);
  assert.equal(byC.status, 200, JSON.stringify(byC.body));
  assert.equal((await versionRow(code, "1.1")).approval_fallback, true);

  // The chain stops at the version in force: A may approve B's edit of A's published version.
  const v12 = await call(ADMIN_2, "POST", `/api/templates/${code}/versions/1.1/edit`, { text_patches: [{ find: "When: ", replace: "Day: " }], change_summary: "Another" });
  assert.equal(v12.status, 201);
  assert.equal((await call(ADMIN_2, "POST", `/api/templates/${code}/versions/1.2/submit`, {})).status, 200);
  const byAAgain = await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.2/approve`, { confirm_text: publishText(code, "1.2"), reason: REASON });
  assert.equal(byAAgain.status, 200, JSON.stringify(byAAgain.body));
});

test("a blocked rollback gets through with mappings, and never uses the target's old ones (I3)", async () => {
  const code = await publishedTemplate();
  const v10 = await versionRow(code, "1.0");
  // v1.1 adds {{deployment.required_hours}}; rows pinned to v1.1 use it.
  const v = await pendingEdit(code, "1.0", [{ find: "{{input.date}}", replace: "{{input.date}} {{deployment.required_hours}}" }]);
  assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/approve`, { confirm_text: publishText(code, v), reason: REASON })).status, 200);
  const v11 = await versionRow(code, v);
  // A mapping stored for v1.0 long ago (its own submission) must not count for the rollback.
  await pool.query(`INSERT INTO form_field_mappings (version_id, from_field, to_field) VALUES ($1, 'deployment.required_hours', NULL)`, [v10.id]);
  await insertPinned(
    `INSERT INTO journals (student_id, week_start, activities, learnings, status, template_version_id) VALUES ('T4-STU-1', '2026-03-02', 'a', 'b', 'Returned', $1)`,
    [v11.id]
  );
  const back = { confirm_text: `ROLLBACK ${code} v1.0`, reason: "The new field confused trainees." };
  try {
    const blocked = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/rollback`, back);
    assert.equal(blocked.status, 422, JSON.stringify(blocked.body));
    assert.equal(blocked.body.code, "FIELDS_IN_USE");
    assert.deepEqual(blocked.body.fields, ["deployment.required_hours"]);
    // Task 9 fix round 1 (M2): the rollback dialog reads the target's change report (no `against`: the
    // version in force) and offers a mapping for each blocked field. It must name the same fields the
    // rollback refuses over, so the target's own old mappings do not count there either.
    const report = await call(DIRECTOR, "GET", `/api/templates/${code}/versions/1.0/diff`);
    assert.equal(report.status, 200, JSON.stringify(report.body));
    assert.equal(report.body.against.version, v, "compared with the version in force");
    assert.equal(report.body.publishBlock.blocked, true);
    assert.deepEqual(report.body.publishBlock.fields, blocked.body.fields);
    const badMap = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/rollback`, { ...back, mappings: [{ from: "company.name", to: null }] });
    assert.equal(badMap.status, 400);
    assert.equal(badMap.body.code, "BAD_MAPPING");
    // The route also reads `fieldMappings` (the older name).
    const badTarget = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/rollback`, { ...back, fieldMappings: [{ from: "deployment.required_hours", to: "no.such" }] });
    assert.equal(badTarget.status, 400);
    // The body the dialog sends: `mappings`, one {from, to} per blocked field of the report.
    const rolled = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/rollback`, {
      ...back,
      mappings: report.body.publishBlock.fields.map((from) => ({ from, to: null })),
    });
    assert.equal(rolled.status, 200, JSON.stringify(rolled.body));
    assert.equal((await versionRow(code, "1.0")).status, "published");
    const trail = (await audits(v10.id)).find((a) => a.action === "template.rollback");
    assert.deepEqual(trail.details.mappings, ["deployment.required_hours -> (none)"]);
  } finally {
    await pool.query(`DELETE FROM journals WHERE student_id = 'T4-STU-1'`);
  }
});

test("the fallback admin may not be an account the uploader made (I4)", async () => {
  await setDirector(false);
  // Made before the upload, but by T4-ADM-1: once through its grant, once through the audit trail.
  await pool.query(
    `INSERT INTO system_admins (admin_id, email, password, name, must_change_password) VALUES
       ('T4-ADM-G', 't4-admg@x.test', 'x', 'Made Up Admin G', FALSE), ('T4-ADM-L', 't4-adml@x.test', 'x', 'Made Up Admin L', FALSE);
     INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason) VALUES ('admin', 'T4-ADM-G', 'admin', 'system', NULL, 'T4-ADM-1 ', 'test');
     INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id) VALUES ('admin', 'T4-ADM-1', 'account.create', 'admin', 'T4-ADM-L');`
  );
  const code = await newTemplate();
  await upload(ADMIN_1, code, FORM_V1());
  assert.equal((await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/submit`, {})).status, 200);
  const body = { confirm_text: publishText(code, "1.0"), reason: REASON };
  for (const as of ["admin|T4-ADM-G", "admin|T4-ADM-L"]) {
    const answer = await call(as, "POST", `/api/templates/${code}/versions/1.0/approve`, body);
    assert.equal(answer.status, 403, `${as}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, "FALLBACK_SAME_PERSON");
  }
  assert.equal((await versionRow(code, "1.0")).status, "pending_approval");
  assert.equal((await call(ADMIN_2, "POST", `/api/templates/${code}/versions/1.0/approve`, body)).status, 200, "an account the uploader did not make");
});

test("the fallback admin may not be an account made after the version was uploaded (I4)", async () => {
  await setDirector(false);
  const code = await newTemplate();
  await upload(ADMIN_1, code, FORM_V1());
  assert.equal((await call(ADMIN_1, "POST", `/api/templates/${code}/versions/1.0/submit`, {})).status, 200);
  await pool.query(`INSERT INTO system_admins (admin_id, email, password, name, must_change_password) VALUES ('T4-ADM-NEW', 't4-admnew@x.test', 'x', 'Made Up Admin New', FALSE)`);
  const answer = await call("admin|T4-ADM-NEW", "POST", `/api/templates/${code}/versions/1.0/approve`, { confirm_text: publishText(code, "1.0"), reason: REASON });
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(answer.body.code, "FALLBACK_ACCOUNT_TOO_NEW");
  assert.equal((await versionRow(code, "1.0")).status, "pending_approval");
});

test("a character reference that is not a character is a 400, not a 500 (M3)", () => {
  const entries = unzipSync(FORM_V1());
  const xml = strFromU8(entries["word/document.xml"]);
  assert.match(xml, /Company: /);
  entries["word/document.xml"] = strToU8(xml.replace("Company: ", "Company: &#x110000;"));
  const bytes = zipSync(entries);
  assert.throws(
    () => applyTextPatches(bytes, [{ find: "Company", replace: "Agency" }]),
    (error) => error instanceof TemplateError && error.status === 400 && error.code === "BAD_XML"
  );
});

// ---------------------------------------------------------------- Task 4 re-review N1, N6 (carried into Task 5)

test("an edit of the archived seed FM-10b, never approved, still needs the Director (N1)", async () => {
  // Store FM-10b's seed file, as the server does at start (only that one form).
  const entry = JSON.parse(fs.readFileSync(path.join(seedDir, "MANIFEST.json"), "utf8")).find((e) => e.code === "FM-AA-INT-10b");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t4-n1-"));
  fs.copyFileSync(path.join(seedDir, entry.file), path.join(dir, entry.file));
  fs.writeFileSync(path.join(dir, "MANIFEST.json"), JSON.stringify([entry]));
  const report = await seedTemplateFiles(pool, dir);
  assert.deepEqual(report.problems, []);
  const seed = await versionRow("FM-AA-INT-10b", "1.0");
  assert.equal(seed.status, "archived");
  assert.equal(seed.published_at, null, "seeded archived, never approved");

  await setDirector(false);
  const edited = await call(ADMIN_1, "POST", `/api/templates/FM-AA-INT-10b/versions/1.0/edit`, { schema_patch: {}, change_summary: "Reissued the old MOA" });
  assert.equal(edited.status, 201, JSON.stringify(edited.body));
  const v = edited.body.version.version;
  assert.equal(edited.body.version.edited_from, seed.id);
  assert.equal((await call(ADMIN_1, "POST", `/api/templates/FM-AA-INT-10b/versions/${v}/submit`, {})).status, 200);
  const byB = await call(ADMIN_2, "POST", `/api/templates/FM-AA-INT-10b/versions/${v}/approve`, { confirm_text: publishText("FM-AA-INT-10b", v), reason: REASON });
  assert.equal(byB.status, 403, JSON.stringify(byB.body));
  assert.equal(byB.body.code, "DIRECTOR_APPROVES_SEED", "the chain walks past an archived version that was never in force");
  await setDirector(true);
});

test("edited_from cannot change once a version has left draft (N6)", async () => {
  const code = await newTemplate();
  assert.equal((await upload(ADMIN_1, code, FORM_V1())).status, 201);
  const edited = await call(ADMIN_2, "POST", `/api/templates/${code}/versions/1.0/edit`, { text_patches: [{ find: "Date: ", replace: "On: " }], change_summary: "A label" });
  assert.equal(edited.status, 201);
  const row = await versionRow(code, "1.1");
  // A draft may still be relinked (nothing has been decided on it).
  await pool.query(`UPDATE form_template_versions SET edited_from = edited_from WHERE id = $1`, [row.id]);
  assert.equal((await call(ADMIN_2, "POST", `/api/templates/${code}/versions/1.1/submit`, {})).status, 200);
  await assert.rejects(pool.query(`UPDATE form_template_versions SET edited_from = NULL WHERE id = $1`, [row.id]), (error) => error.code === "55000");
  const other = await versionRow(code, "1.0");
  await pool.query(`UPDATE form_template_versions SET status = 'pending_approval' WHERE id = $1`, [other.id]);
  await assert.rejects(pool.query(`UPDATE form_template_versions SET edited_from = $2 WHERE id = $1`, [other.id, row.id]), (error) => error.code === "55000");
});

// ---------------------------------------------------------------- reading, scope

test("history, diff and file: coordinators see what has been in force, for their campus only", async () => {
  const everywhere = await publishedTemplate(null);
  await pendingEdit(everywhere);
  const ac = await publishedTemplate(1);
  const other = await publishedTemplate(2);

  const history = await call(COORDINATOR, "GET", `/api/templates/${everywhere}/versions`);
  assert.equal(history.status, 200);
  assert.deepEqual(history.body.versions.map((v) => v.status), ["published"], "no drafts or pending versions");
  const adminHistory = await call(ADMIN_1, "GET", `/api/templates/${everywhere}/versions`);
  assert.deepEqual(adminHistory.body.versions.map((v) => v.status).sort(), ["pending_approval", "published"]);
  assert.equal((await call(COORDINATOR, "GET", `/api/templates/${ac}/versions`)).status, 200);
  assert.equal((await call(COORDINATOR, "GET", `/api/templates/${other}/versions`)).status, 404, "another campus's form");

  const list = await call(COORDINATOR, "GET", `/api/templates`);
  const codesSeen = list.body.templates.map((t) => t.code);
  assert.ok(codesSeen.includes(everywhere) && codesSeen.includes(ac));
  assert.ok(!codesSeen.includes(other));
  assert.equal(list.body.templates.find((t) => t.code === ac).published.version, "1.0");
  assert.equal(list.body.templates[0].pending, undefined, "what waits is for the admin and the Director");
  const staffList = await call(DIRECTOR, "GET", `/api/templates`);
  assert.ok(staffList.body.templates.map((t) => t.code).includes(other));
  assert.equal(staffList.body.templates.find((t) => t.code === everywhere).pending, 1);
  assert.equal(staffList.body.pending_versions, undefined, "omitted unless include=pending");

  // Single-request pending list for Director/admin (avoids N+1 on Form approvals); empty for coordinators.
  const withPending = await call(DIRECTOR, "GET", `/api/templates?include=pending`);
  assert.equal(withPending.status, 200);
  const foundPending = withPending.body.pending_versions.find((v) => v.code === everywhere && v.version === "1.1");
  assert.ok(foundPending, "Director receives pending_versions inline");
  assert.equal(foundPending.status, "pending_approval");
  assert.ok("schedule" in foundPending);
  const coordPending = await call(COORDINATOR, "GET", `/api/templates?include=pending`);
  assert.equal(coordPending.status, 200);
  assert.deepEqual(coordPending.body.pending_versions, [], "coordinators never see pending versions");

  const file = await call(COORDINATOR, "GET", `/api/templates/${ac}/versions/1.0/file`);
  assert.equal(file.status, 200);
  assert.equal(sha(file.body), (await versionRow(ac, "1.0")).sha256);
  assert.equal((await call(COORDINATOR, "GET", `/api/templates/${other}/versions/1.0/file`)).status, 404);
  assert.equal((await call(COORDINATOR, "GET", `/api/templates/${everywhere}/versions/1.1/file`)).status, 404, "a pending version");
  assert.equal((await call(ADMIN_1, "GET", `/api/templates/${everywhere}/versions/1.1/file`)).status, 200);
  assert.equal((await call(COORDINATOR, "GET", `/api/templates/${everywhere}/versions/1.1/diff`)).status, 403);
  const firstDiff = await call(ADMIN_1, "GET", `/api/templates/${everywhere}/versions/1.0/diff`);
  assert.equal(firstDiff.status, 200);
  assert.equal(firstDiff.body.against, null, "the version in force has nothing to compare with");
});

// ---------------------------------------------------------------- the real API (shared database)

test("the API: everyone signed in reads the library; only the admin uploads; a coordinator cannot approve", async () => {
  const coordinator = await login("coordinator", coordinatorEmail, coordinatorPassword);
  const student = await login("student", studentEmail, studentPassword);
  const asCoordinator = { headers: authHeaders(coordinator.token) };
  const list = await jsonRequest("/api/templates", asCoordinator);
  assert.equal(list.response.status, 200);
  assert.ok(list.body.templates.some((t) => t.code === "FM-AA-INT-01"));
  assert.equal((await jsonRequest("/api/templates", { headers: authHeaders(student.token) })).response.status, 200);
  assert.equal((await jsonRequest("/api/templates")).response.status, 401);

  const approve = await jsonRequest("/api/templates/FM-AA-INT-01/versions/1.0/approve", {
    method: "POST",
    headers: { ...authHeaders(coordinator.token), "Content-Type": "application/json" },
    body: JSON.stringify({ confirm_text: "PUBLISH FM-AA-INT-01 v1.0", reason: REASON }),
  });
  assert.equal(approve.response.status, 403);
  const uploadAnswer = await jsonRequest("/api/templates/FM-AA-INT-01/versions", { method: "POST", headers: authHeaders(coordinator.token) });
  assert.equal(uploadAnswer.response.status, 403);
  const history = await jsonRequest("/api/templates/FM-AA-INT-01/versions", asCoordinator);
  assert.equal(history.response.status, 200);
  assert.deepEqual(history.body.versions, [], "the seeded versions await approval: nothing in force yet");
  assert.equal((await jsonRequest("/api/templates/FM-AA-INT-01/versions", { headers: authHeaders(student.token) })).response.status, 403);
  assert.equal((await jsonRequest("/api/templates/FM-AA-INT-01/versions/1.0/file", asCoordinator)).response.status, 404, "not published");
});

// ---------------------------------------------------------------- carried into Task 6 (T4 M1)

test("a scheduled version that can no longer go out is told once to its approver and the admins, and no longer tried (T4 M1)", async () => {
  const code = await publishedTemplate();
  const a = await pendingEdit(code, "1.0", [{ find: "Date: ", replace: "On: " }]);
  const b = await pendingEdit(code, "1.0", [{ find: "Date: ", replace: "At: " }]);
  const later = new Date(Date.now() + 3600e3).toISOString();
  const scheduled = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${b}/approve`, { confirm_text: publishText(code, b), reason: REASON, effective_at: later });
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  // Another version goes out first: b's change report is now against the wrong version.
  assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${a}/approve`, { confirm_text: publishText(code, a), reason: REASON })).status, 200);
  const rowB = await versionRow(code, b);
  await pool.query(`UPDATE form_template_versions SET effective_at = NOW() - interval '1 second' WHERE id = $1`, [rowB.id]);

  const told = [];
  const tell = async (to, note) => {
    told.push({ to, note });
  };
  const first = await publishDue(pool, { tell });
  assert.ok(first.failed.some((f) => f.id === rowB.id && f.code === "STALE"), JSON.stringify(first));
  const failedRow = await versionRow(code, b);
  assert.ok(failedRow.schedule_failed_at, "the schedule is marked failed");
  assert.match(failedRow.schedule_failure, /another version/i);
  assert.equal(failedRow.status, "pending_approval", "still waiting for the approver to decide");

  const admins = (await pool.query(`SELECT admin_id FROM system_admins WHERE is_active ORDER BY admin_id`)).rows.map((r) => `admin|${r.admin_id}`);
  assert.deepEqual(told.map((t) => `${t.to.role}|${t.to.id}`).sort(), ["director|T4-DIR", ...admins].sort(), "the approver and every active admin, once each");
  assert.ok(told.every((t) => t.note.title && t.note.message.includes(code)), JSON.stringify(told[0]));

  // The next minutes: not tried again, nobody told again.
  for (let minute = 0; minute < 2; minute += 1) {
    const next = await publishDue(pool, { tell });
    assert.ok(!next.failed.some((f) => f.id === rowB.id) && !next.skipped.some((s) => s.id === rowB.id), JSON.stringify(next));
  }
  assert.equal(told.length, admins.length + 1);
  const trail = (await audits(rowB.id)).filter((x) => x.action === "template.schedule_failed");
  assert.equal(trail.length, 1, "audited once");
  assert.equal(trail[0].details.code, "STALE");

  // Sent back by the approver: the failure is cleared with the approval.
  assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${b}/reject`, { reason: "Another version went out first." })).status, 200);
  const back = await versionRow(code, b);
  assert.equal(back.status, "draft");
  assert.equal(back.schedule_failed_at, null);
  assert.equal(back.schedule_failure, null);
});

test("the versions list shows a failed schedule and its reason, and a cleared one after it is sent back (T6 M8)", async () => {
  const code = await publishedTemplate();
  const a = await pendingEdit(code, "1.0", [{ find: "Date: ", replace: "On: " }]);
  const b = await pendingEdit(code, "1.0", [{ find: "Date: ", replace: "At: " }]);
  const later = new Date(Date.now() + 3600e3).toISOString();
  assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${b}/approve`, { confirm_text: publishText(code, b), reason: REASON, effective_at: later })).status, 200);
  const scheduleOf = async (as = ADMIN_1) => {
    const list = await call(as, "GET", `/api/templates/${code}/versions`);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    return list.body.versions.find((v) => v.version === b).schedule;
  };
  assert.equal((await scheduleOf()).state, "scheduled");
  assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${a}/approve`, { confirm_text: publishText(code, a), reason: REASON })).status, 200);
  await pool.query(`UPDATE form_template_versions SET effective_at = NOW() - interval '1 second' WHERE id = $1`, [(await versionRow(code, b)).id]);
  await publishDue(pool, { tell: async () => {} });

  const failed = await scheduleOf();
  assert.equal(failed.state, "failed");
  assert.match(failed.reason, /another version/i);
  assert.ok(failed.failed_at);
  assert.equal((await scheduleOf(DIRECTOR)).state, "failed", "the Director sees it too");

  assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${b}/reject`, { reason: "Another version went out first." })).status, 200);
  const cleared = await scheduleOf();
  assert.equal(cleared.state, "cleared");
  assert.match(cleared.reason, /another version/i, "why it had failed");
  assert.ok(cleared.failed_at);
});

test("a transient failure of the publish job is not marked failed: it is tried again next minute (T4 M1)", async () => {
  const code = await publishedTemplate();
  const v = await pendingEdit(code);
  const later = new Date(Date.now() + 3600e3).toISOString();
  assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${v}/approve`, { confirm_text: publishText(code, v), reason: REASON, effective_at: later })).status, 200);
  const row = await versionRow(code, v);
  await pool.query(`UPDATE form_template_versions SET effective_at = NOW() - interval '1 second' WHERE id = $1`, [row.id]);
  // A database that drops every connection: nothing is decided about the version.
  const broken = { query: pool.query.bind(pool), connect: async () => { throw new Error("connection refused"); } };
  const told = [];
  const result = await publishDue(broken, { tell: async (to) => told.push(to) });
  assert.ok(result.skipped.some((s) => s.id === row.id), JSON.stringify(result));
  assert.ok(!result.failed.some((f) => f.id === row.id));
  assert.equal(told.length, 0);
  assert.equal((await versionRow(code, v)).schedule_failed_at, null);
  assert.ok((await publishDue(pool)).published.includes(row.id), "published once the database is back");
});

test("the API server schedules templates.publish_due every minute", async () => {
  const client = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await client.connect();
  try {
    let rows = [];
    for (let attempt = 0; attempt < 50 && rows.length === 0; attempt += 1) {
      rows = (await client.query(`SELECT name, cron FROM pgboss.schedule WHERE name = 'templates.publish_due'`).catch(() => ({ rows: [] }))).rows;
      if (!rows.length) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.deepEqual(rows, [{ name: "templates.publish_due", cron: "* * * * *" }]);
  } finally {
    await client.end();
  }
});

// ---------------------------------------------------------------- Task 9: what the screens read

test("the versions list tells the admin and the Director whether a Director is active (the fallback), never a coordinator (Task 9)", async () => {
  const code = await publishedTemplate();
  await setDirector(true);
  const withDirector = await call(ADMIN_1, "GET", `/api/templates/${code}/versions`);
  assert.equal(withDirector.status, 200, JSON.stringify(withDirector.body));
  assert.equal(withDirector.body.director_active, true);
  assert.equal((await call(DIRECTOR, "GET", `/api/templates/${code}/versions`)).body.director_active, true);
  await setDirector(false);
  assert.equal((await call(ADMIN_1, "GET", `/api/templates/${code}/versions`)).body.director_active, false);
  const coordinator = await call(COORDINATOR, "GET", `/api/templates/${code}/versions`);
  assert.equal(coordinator.status, 200);
  assert.equal("director_active" in coordinator.body, false);
});

test("the library gives the admin and the Director how many faculty were told and how many have read the version in force (Task 9)", async () => {
  const code = await publishedTemplate();
  const rowOf = async (as) => (await call(as, "GET", "/api/templates")).body.templates.find((t) => t.code === code);
  const before = await rowOf(ADMIN_1);
  const counted = await call(ADMIN_1, "GET", `/api/templates/${code}/versions/1.0/acknowledgements`);
  assert.equal(counted.status, 200);
  assert.ok(counted.body.told >= 1, "the coordinator was to be told");
  assert.equal(before.told, counted.body.told);
  assert.equal(before.acknowledged, 0);
  assert.equal((await call(COORDINATOR, "POST", `/api/templates/${code}/versions/1.0/acknowledge`)).status, 201);
  assert.equal((await rowOf(DIRECTOR)).acknowledged, 1);
  // Fix round 1 N4: someone in scope who was never told (scope gained after the publish) reads it too.
  // "Read by n of m" counts only those told, so n never passes m; both reads agree.
  const v10 = await versionRow(code, "1.0");
  await pool.query(
    `INSERT INTO template_acknowledgements (version_id, published_at, account_kind, account_id) VALUES ($1, $2, 'faculty', 'T4-CO-LATE')`,
    [v10.id, v10.published_at]
  );
  const after = await rowOf(ADMIN_1);
  const list = (await call(ADMIN_1, "GET", `/api/templates/${code}/versions/1.0/acknowledgements`)).body;
  assert.equal(after.acknowledged, 1, "an acknowledgement from someone never told is not counted");
  assert.ok(after.acknowledged <= after.told);
  assert.equal(list.acknowledged, after.acknowledged, "the library and the acknowledgements list count alike");
  assert.equal(list.told, after.told);
  const coordinatorRow = await rowOf(COORDINATOR);
  assert.equal("told" in coordinatorRow, false, "faculty see no counts");
  assert.equal("acknowledged" in coordinatorRow, false);
});
