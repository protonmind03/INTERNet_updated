// Form template backup, retention, purge and restore (Plan A, Task 5; design A §7, §9).
//
// Like templates-lifecycle.test.cjs, this file keeps its templates, Director and
// administrators in a database of its own (migrated fresh, dropped at the end) and
// runs the real route handlers (routes/templates.ts) in a small app of its own. The
// backup "bucket" is a local directory (TEMPLATE_BACKUP_DIR) with a test key; the
// primary store is the API's PRIVATE_UPLOAD_DIR. The last test reads the real API
// server's job schedule.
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
const { formDocx, p } = require("./fixtures/templates/build-field-fixtures.cjs");

// The backup store and its key, read by templates/backup.ts when it is used.
const BUCKET = fs.mkdtempSync(path.join(os.tmpdir(), "t5-bucket-"));
const KEY_1 = crypto.randomBytes(32).toString("base64");
process.env.TEMPLATE_BACKUP_DIR = BUCKET;
process.env.TEMPLATE_BACKUP_KEYS = `t5k1:${KEY_1}`;
delete process.env.R2_TEMPLATE_BACKUP_BUCKET;

require("tsx/cjs");
const { resolveScope, withScope } = require("../src/auth/scope.ts");
const { registerTemplateRoutes } = require("../src/routes/templates.ts");
const { backupSetup, localBackupStore, sealBackup, useBackupStoreForTests, verifyBackup } = require("../src/templates/backup.ts");
const { backupAlerts, purgeDue, verifyBackups } = require("../src/templates/retention.ts");
const { permissionFor } = require("../src/auth/permissions.ts");
const { JOB_NAMES } = require("../src/jobs/registry.ts");

const backendDir = path.join(__dirname, "..");
const uploads = path.resolve(process.env.PRIVATE_UPLOAD_DIR || path.join(backendDir, "private-uploads"));
const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

const OWN_DB = `internet_ojt_t5_${process.pid}`;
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
  coordinator: "SELECT is_active FROM coordinators WHERE coordinator_id = $1",
  director: "SELECT is_active FROM directors WHERE director_id = $1",
  admin: "SELECT is_active FROM system_admins WHERE admin_id = $1",
};
const KIND = { coordinator: "faculty", director: "director", admin: "admin" };

/** server.ts requireRole, in short: x-test-as "role|id". */
const gate = (roles) => {
  const allowed = [].concat(roles);
  return async (req, res, next) => {
    try {
      const [role, id] = String(req.get("x-test-as") || "").split("|");
      if (!allowed.includes(role)) return res.status(403).json({ message: `${allowed.join(" or ")} access only.` });
      const found = await pool.query(ACCOUNT[role], [id]);
      if (!found.rows[0]?.is_active) return res.status(403).json({ message: "This account is unavailable." });
      req.auth = { role, id, activeRole: role, accountKind: KIND[role] };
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
    `INSERT INTO directors (director_id, email, password, name, is_active, must_change_password) VALUES ('T5-DIR', 't5-dir@x.test', 'x', 'Made Up Director', TRUE, FALSE);
     INSERT INTO system_admins (admin_id, email, password, name, must_change_password) VALUES ('T5-ADM-1', 't5-adm1@x.test', 'x', 'Made Up Admin One', FALSE);
     INSERT INTO coordinators (coordinator_id, email, password, name) VALUES ('T5-CO', 't5-co@x.test', 'x', 'Made Up Coordinator');
     INSERT INTO students (student_id, email, password, name, campus_id) VALUES ('T5-STU-1', 't5-stu@x.test', 'x', 'Realname Persona Delacruz', 1);
     INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, reason) VALUES ('faculty', 'T5-CO', 'coordinator', 'system', NULL, 'Task 5 test');`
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
  fs.rmSync(BUCKET, { recursive: true, force: true });
});

// ---------------------------------------------------------------- helpers

const DIRECTOR = "director|T5-DIR";
const ADMIN = "admin|T5-ADM-1";
const COORDINATOR = "coordinator|T5-CO";
const REASON = "Checked against the PSU original.";

async function call(as, method, route, body) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { "x-test-as": as, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const type = response.headers.get("content-type") || "";
  const payload = type.includes("json") ? await response.json() : Buffer.from(await response.arrayBuffer());
  return { status: response.status, body: payload };
}

async function upload(code, bytes, version) {
  const form = new FormData();
  form.append("file", new Blob([bytes]), "form.docx");
  form.append("change_summary", "Task 5 test upload");
  if (version) form.append("version", version);
  const response = await fetch(`${base}/api/templates/${code}/versions`, { method: "POST", headers: { "x-test-as": ADMIN }, body: form });
  return { status: response.status, body: await response.json() };
}

const versionRow = async (code, version) =>
  (
    await pool.query(
      `SELECT v.*, to_char(v.purge_after, 'YYYY-MM-DD') AS purge_day FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id WHERE t.code = $1 AND v.version = $2`,
      [code, version]
    )
  ).rows[0];
const auditRows = async (action) => (await pool.query(`SELECT * FROM audit_log WHERE action = $1 ORDER BY id`, [action])).rows;
const primaryPath = (row) => path.join(uploads, row.source_key);
const backupPath = (row) => path.join(BUCKET, ...row.backup_key.split("/"));

let codes = 0;
async function newTemplate() {
  codes += 1;
  const code = `A-FX-T5-${codes}`;
  await pool.query(`INSERT INTO form_templates (code, title, audience) VALUES ($1, 'Task 5 test form', '{student}')`, [code]);
  return code;
}

const formV = (n) => formDocx({ body: [p("Name of Trainee: ", "{{student.name}}"), p(`Revision ${n} `, "{{input.date}}")] });

async function publish(code, version) {
  assert.equal((await call(ADMIN, "POST", `/api/templates/${code}/versions/${version}/submit`, {})).status, 200);
  const approved = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${version}/approve`, { confirm_text: `PUBLISH ${code} v${version}`, reason: REASON });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
}

/** A template whose v1.0 is archived (v1.1 replaced it); `backup: false` uploads v1.0 with no backup store. */
async function archivedTemplate({ backup = true } = {}) {
  const code = await newTemplate();
  const saved = process.env.TEMPLATE_BACKUP_DIR;
  if (!backup) process.env.TEMPLATE_BACKUP_DIR = "";
  try {
    assert.equal((await upload(code, formV(0), "1.0")).status, 201);
  } finally {
    process.env.TEMPLATE_BACKUP_DIR = saved;
  }
  await publish(code, "1.0");
  assert.equal((await upload(code, formV(1), "1.1")).status, 201);
  await publish(code, "1.1");
  const row = await versionRow(code, "1.0");
  assert.equal(row.status, "archived");
  return { code, row };
}

const makeDue = (row) => pool.query(`UPDATE form_template_versions SET purge_after = CURRENT_DATE - 1 WHERE id = $1`, [row.id]);
const skippedOf = (result, row) => result.skipped.find((s) => s.id === row.id);

// ---------------------------------------------------------------- backup at upload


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

test("an upload is backed up, encrypted, with a manifest row, and verified", async () => {
  const code = await newTemplate();
  const bytes = formV(0);
  const answer = await upload(code, bytes, "1.0");
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  const row = await versionRow(code, "1.0");
  assert.ok(row.backup_key, "backup_key recorded");
  assert.ok(row.backup_verified_at, "verified straight after the copy");
  const blob = fs.readFileSync(backupPath(row));
  assert.ok(!blob.includes(Buffer.from("word/document.xml")), "the copy is not the plain .docx");
  const manifest = (await pool.query(`SELECT * FROM form_template_backups WHERE version_id = $1`, [row.id])).rows;
  assert.equal(manifest.length, 1);
  assert.equal(manifest[0].sha256, row.sha256);
  assert.equal(manifest[0].key_id, "t5k1");
  assert.equal(manifest[0].object_key, row.backup_key);
  assert.ok(!JSON.stringify(manifest[0]).includes(KEY_1), "the key itself is never stored");

  const list = await call(ADMIN, "GET", `/api/templates/backups?code=${code}`);
  assert.equal(list.status, 200);
  assert.equal(list.body.backups.length, 1);
  assert.equal(list.body.backups[0].version, "1.0");
  assert.equal(list.body.backups[0].sha256, row.sha256);
  assert.equal((await call(DIRECTOR, "GET", `/api/templates/backups?code=${code}`)).status, 403);
  assert.equal((await call(COORDINATOR, "GET", `/api/templates/backups?code=${code}&version=1.0`)).status, 403);
});

test("with no backup store the upload still works and the backup is recorded missing", async () => {
  const code = await newTemplate();
  const saved = process.env.TEMPLATE_BACKUP_DIR;
  process.env.TEMPLATE_BACKUP_DIR = "";
  try {
    assert.equal((await upload(code, formV(0), "1.0")).status, 201);
  } finally {
    process.env.TEMPLATE_BACKUP_DIR = saved;
  }
  const row = await versionRow(code, "1.0");
  assert.equal(row.backup_key, null);
  assert.equal((await call(ADMIN, "GET", `/api/templates/backups?code=${code}`)).body.backups.length, 0);
});

// ---------------------------------------------------------------- purge

test("purge skips when backup is missing", async () => {
  const { code, row } = await archivedTemplate({ backup: false });
  await makeDue(row);
  const result = await purgeDue(pool, { dryRun: false });
  assert.equal(skippedOf(result, row)?.reason, "no_backup");
  assert.ok(!result.purged.includes(row.id));
  assert.ok(fs.existsSync(primaryPath(row)), "the file is kept");
  assert.equal((await versionRow(code, "1.0")).status, "archived");

  // A backup recorded but gone from the bucket is the same.
  const other = await archivedTemplate();
  fs.rmSync(backupPath(other.row));
  await makeDue(other.row);
  const again = await purgeDue(pool, { dryRun: false });
  assert.equal(skippedOf(again, other.row)?.reason, "missing");
  assert.ok(fs.existsSync(primaryPath(other.row)));
  assert.equal((await versionRow(other.code, "1.0")).status, "archived");
});

test("purge skips on sha mismatch", async () => {
  const { code, row } = await archivedTemplate();
  // A copy that decrypts (same key, same version) but is another file.
  fs.writeFileSync(backupPath(row), sealBackup({ versionId: row.id, sha256: row.sha256 }, formV(99)).blob);
  await makeDue(row);
  const result = await purgeDue(pool, { dryRun: false });
  assert.equal(skippedOf(result, row)?.reason, "sha_mismatch");
  assert.ok(fs.existsSync(primaryPath(row)));
  assert.equal((await versionRow(code, "1.0")).status, "archived");

  // A copy that was changed after it was written does not decrypt at all.
  const other = await archivedTemplate();
  const blob = fs.readFileSync(backupPath(other.row));
  blob[blob.length - 5] ^= 0xff;
  fs.writeFileSync(backupPath(other.row), blob);
  assert.deepEqual(await verifyBackup(pool, other.row.id), { ok: false, reason: "decrypt_failed" });
  // Another version's copy put in its place does not decrypt either (the version is bound in).
  const third = await archivedTemplate();
  fs.copyFileSync(backupPath(other.row), backupPath(third.row));
  assert.equal((await verifyBackup(pool, third.row.id)).ok, false);
});

test("purge skips under legal hold", async () => {
  const { code, row } = await archivedTemplate();
  const noReason = await call(ADMIN, "PUT", `/api/templates/${code}/settings`, { legal_hold: true });
  assert.equal(noReason.status, 200, "a hold may be put on without a reason");
  await makeDue(row);
  const result = await purgeDue(pool, { dryRun: false });
  assert.equal(skippedOf(result, row)?.reason, "legal_hold");
  assert.ok(fs.existsSync(primaryPath(row)));

  // Lifting a hold opens the way to deletion: it needs a reason.
  const lift = await call(ADMIN, "PUT", `/api/templates/${code}/settings`, { legal_hold: false });
  assert.equal(lift.status, 400);
  assert.equal(lift.body.code, "REASON_REQUIRED");
  assert.equal((await call(ADMIN, "PUT", `/api/templates/${code}/settings`, { legal_hold: false, reason: "The audit request was closed." })).status, 200);
  const after = await purgeDue(pool, { dryRun: false });
  assert.ok(after.purged.includes(row.id));
});

test("dry run changes nothing", async () => {
  const { code, row } = await archivedTemplate();
  await makeDue(row);
  const before = await versionRow(code, "1.0");
  const audits = (await pool.query(`SELECT COUNT(*)::int AS n FROM audit_log`)).rows[0].n;
  const result = await purgeDue(pool, { dryRun: true });
  assert.ok(result.purged.includes(row.id), "listed as what would go");
  const now = await versionRow(code, "1.0");
  assert.equal(now.status, "archived");
  assert.equal(now.purged_at, null);
  assert.deepEqual(now.backup_verified_at, before.backup_verified_at);
  assert.ok(fs.existsSync(primaryPath(row)));
  assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM audit_log`)).rows[0].n, audits);
});

test("purge deletes primary only after verification", async () => {
  const { code, row } = await archivedTemplate();
  await makeDue(row);
  const result = await purgeDue(pool, { dryRun: false });
  assert.ok(result.purged.includes(row.id), JSON.stringify(result));
  const now = await versionRow(code, "1.0");
  assert.equal(now.status, "purged");
  assert.ok(now.purged_at);
  assert.equal(now.source_key, row.source_key, "the key is kept (ledger M3)");
  assert.ok(now.backup_verified_at >= row.backup_verified_at);
  assert.ok(!fs.existsSync(primaryPath(row)), "the primary file is gone");
  assert.ok(fs.existsSync(backupPath(row)), "the backup stays");
  const audit = (await auditRows("template.purge")).find((a) => a.entity_id === String(row.id));
  assert.ok(audit, "audited");
  assert.equal(audit.details.backup_key, row.backup_key);
  // Not due yet: never taken.
  const later = await archivedTemplate();
  assert.ok(!(await purgeDue(pool, { dryRun: false })).purged.includes(later.row.id));
  assert.ok(fs.existsSync(primaryPath(later.row)));
  // A purged version's history still shows it; its file is gone.
  assert.equal((await call(ADMIN, "GET", `/api/templates/${code}/versions/1.0/file`)).status, 409);
});

// ---------------------------------------------------------------- retention settings

test("retention shortening without reason → 400", async () => {
  const shorter = await call(ADMIN, "PUT", `/api/templates/settings`, { retention_days: 20 });
  assert.equal(shorter.status, 400);
  assert.equal(shorter.body.code, "REASON_REQUIRED");
  assert.equal((await pool.query(`SELECT value FROM ojt_settings WHERE key = 'template_retention_days'`)).rows[0].value, "30");
  assert.equal((await call(ADMIN, "PUT", `/api/templates/settings`, { retention_days: 400, reason: REASON })).status, 400);
  assert.equal((await call(ADMIN, "PUT", `/api/templates/settings`, { retention_days: "x", reason: REASON })).status, 400);
  assert.equal((await call(COORDINATOR, "PUT", `/api/templates/settings`, { retention_days: 60 })).status, 403);
  assert.equal((await call(DIRECTOR, "PUT", `/api/templates/settings`, { retention_days: 60 })).status, 403);
  // Longer needs no reason.
  assert.equal((await call(ADMIN, "PUT", `/api/templates/settings`, { retention_days: 60 })).status, 200);
  assert.equal((await call(ADMIN, "PUT", `/api/templates/settings`, { retention_days: 30, reason: "Back to the default." })).status, 200);

  // Per template: shorter than what applies now needs a reason too.
  const code = await newTemplate();
  const per = await call(ADMIN, "PUT", `/api/templates/${code}/settings`, { retention_days: 10 });
  assert.equal(per.status, 400);
  assert.equal(per.body.code, "REASON_REQUIRED");
  assert.equal((await call(ADMIN, "PUT", `/api/templates/${code}/settings`, { retention_days: 90 })).status, 200);
  assert.equal((await call(ADMIN, "PUT", `/api/templates/${code}/settings`, { retention_days: null })).status, 400, "back to 30 from 90 is shorter");
  assert.equal((await call(COORDINATOR, "PUT", `/api/templates/${code}/settings`, { retention_days: 120 })).status, 403);
  const settings = await call(ADMIN, "GET", `/api/templates/settings`);
  assert.equal(settings.status, 200);
  assert.equal(settings.body.retention_days, 30);
  assert.equal(settings.body.templates.find((t) => t.code === code).retention_days, 90);
});

test("retention change is audited", async () => {
  const { code, row } = await archivedTemplate();
  const reason = "The office keeps old forms for 45 days.";
  assert.equal((await call(ADMIN, "PUT", `/api/templates/${code}/settings`, { retention_days: 45 })).status, 200);
  const shorten = await call(ADMIN, "PUT", `/api/templates/${code}/settings`, { retention_days: 14, reason });
  assert.equal(shorten.status, 200);
  const audit = (await auditRows("template.retention")).filter((a) => a.entity_id === code);
  assert.equal(audit.length, 2);
  assert.equal(audit[1].actor_id, "T5-ADM-1");
  assert.equal(audit[1].details.from, 45);
  assert.equal(audit[1].details.to, 14);
  assert.equal(audit[1].details.reason, reason);
  // The archived version's deletion date follows the new rule.
  const expected = (await pool.query(`SELECT to_char((archived_at AT TIME ZONE 'Asia/Manila')::date + 14, 'YYYY-MM-DD') AS d FROM form_template_versions WHERE id = $1`, [row.id])).rows[0].d;
  assert.equal((await versionRow(code, "1.0")).purge_day, expected);

  assert.equal((await call(ADMIN, "PUT", `/api/templates/settings`, { retention_days: 31 })).status, 200);
  const global = (await auditRows("template.retention")).filter((a) => a.entity_id === "template_retention_days").pop();
  assert.equal(global.details.from, 30);
  assert.equal(global.details.to, 31);
  assert.equal((await call(ADMIN, "PUT", `/api/templates/settings`, { retention_days: 30, reason: "Back to the default." })).status, 200);
  assert.equal((await auditRows("template.legal_hold")).length >= 1, true, "holds are audited too");
});

// ---------------------------------------------------------------- restore

test("restore gives a draft with the same sha256", async () => {
  const { code, row } = await archivedTemplate();
  await makeDue(row);
  assert.ok((await purgeDue(pool, { dryRun: false })).purged.includes(row.id));

  assert.equal((await call(COORDINATOR, "POST", `/api/templates/${code}/versions/1.0/restore`, { as: "draft", reason: REASON })).status, 403);
  assert.equal((await call(ADMIN, "POST", `/api/templates/${code}/versions/1.0/restore`, { as: "draft" })).status, 400, "a reason is needed");
  assert.equal((await call(ADMIN, "POST", `/api/templates/${code}/versions/1.0/restore`, { as: "published", reason: REASON })).status, 400);
  const restored = await call(ADMIN, "POST", `/api/templates/${code}/versions/1.0/restore`, { as: "draft", reason: "The old layout is needed again." });
  assert.equal(restored.status, 201, JSON.stringify(restored.body));
  const draft = restored.body.version;
  assert.equal(draft.status, "draft");
  assert.equal(draft.sha256, row.sha256);
  assert.equal(draft.edited_from, row.id, "made from the restored version");
  const file = await call(ADMIN, "GET", `/api/templates/${code}/versions/${draft.version}/file`);
  assert.equal(file.status, 200);
  assert.equal(sha(file.body), row.sha256);
  assert.ok((await auditRows("template.restore")).some((a) => a.entity_id === String(draft.id) && a.details.as === "draft"));

  // As archived: the purged version itself comes back, under its own key.
  const back = await call(ADMIN, "POST", `/api/templates/${code}/versions/1.0/restore`, { as: "archived", reason: "Needed for the 2025 audit." });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  const now = await versionRow(code, "1.0");
  assert.equal(now.status, "archived");
  assert.equal(now.purged_at, null);
  assert.equal(now.source_key, row.source_key);
  assert.equal(sha(fs.readFileSync(primaryPath(now))), row.sha256);
  assert.ok(now.purge_day > (await pool.query(`SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS d`)).rows[0].d, "not purged again tomorrow");
  assert.equal((await call(ADMIN, "POST", `/api/templates/${code}/versions/1.0/restore`, { as: "archived", reason: REASON })).status, 409, "already in the store");

  // No backup: nothing to restore from.
  const bare = await archivedTemplate({ backup: false });
  const none = await call(ADMIN, "POST", `/api/templates/${bare.code}/versions/1.0/restore`, { as: "draft", reason: REASON });
  assert.equal(none.status, 409);
  assert.equal(none.body.code, "NO_BACKUP");
});

// ---------------------------------------------------------------- UI facts, jobs

test("UI shows scheduled deletion date (API returns purge_after)", async () => {
  const { code, row } = await archivedTemplate();
  const history = await call(ADMIN, "GET", `/api/templates/${code}/versions`);
  assert.equal(history.status, 200);
  const archived = history.body.versions.find((v) => v.id === row.id);
  const expected = (await pool.query(`SELECT to_char((archived_at AT TIME ZONE 'Asia/Manila')::date + 30, 'YYYY-MM-DD') AS d FROM form_template_versions WHERE id = $1`, [row.id])).rows[0].d;
  assert.equal(archived.purge_after, expected);
  assert.equal(archived.legal_hold, false);
  assert.equal(archived.has_backup, true);
  assert.ok(archived.backup_verified_at);
  assert.equal(archived.backup_key, undefined, "the store key is not shown in the history");
});

test("the verify job backs up what was missed, replaces a broken copy and seals old-key copies again", async () => {
  const { code, row } = await archivedTemplate({ backup: false });
  const broken = await archivedTemplate();
  fs.writeFileSync(backupPath(broken.row), Buffer.from("not a backup"));
  const old = await archivedTemplate();
  // Rotate: a new key is current, the old one stays for reading.
  const KEY_2 = crypto.randomBytes(32).toString("base64");
  try {
    process.env.TEMPLATE_BACKUP_KEYS = `t5k2:${KEY_2}`;
    assert.deepEqual(await verifyBackup(pool, old.row.id, { record: false }), { ok: false, reason: "key_unknown" }, "a retired key cannot read its copies");
    process.env.TEMPLATE_BACKUP_KEYS = `t5k2:${KEY_2},t5k1:${KEY_1}`;
    assert.deepEqual(await verifyBackup(pool, old.row.id), { ok: true }, "while it is listed, an old key still reads");
    const report = await verifyBackups(pool);
    assert.ok(report.backedUp.includes(row.id), JSON.stringify(report));
    assert.ok(report.rebackedUp.includes(broken.row.id), "the broken copy is replaced from the intact primary");
    assert.ok(report.rekeyed.includes(old.row.id), "the old-key copy is sealed again with the current key");
    assert.ok(!report.failed.some((f) => [row.id, broken.row.id, old.row.id].includes(f.id)), JSON.stringify(report.failed));
    const now = await versionRow(code, "1.0");
    assert.ok(now.backup_key && now.backup_verified_at);
    assert.equal((await pool.query(`SELECT key_id FROM form_template_backups WHERE version_id = $1`, [row.id])).rows[0].key_id, "t5k2");
    // Once every copy is under the new key, the old one can be retired.
    process.env.TEMPLATE_BACKUP_KEYS = `t5k2:${KEY_2}`;
    assert.deepEqual(await verifyBackup(pool, old.row.id), { ok: true });
    assert.deepEqual(await verifyBackup(pool, broken.row.id), { ok: true });
  } finally {
    process.env.TEMPLATE_BACKUP_KEYS = `t5k1:${KEY_1}`;
  }
});

// ---------------------------------------------------------------- review fix round 1 (I1, I2, M3, M5, M6, M7)

test("a local backup store is refused on a server unless explicitly allowed, and purge then keeps every file (I1)", async () => {
  const env = { NODE_ENV: "production", TEMPLATE_BACKUP_DIR: BUCKET, TEMPLATE_BACKUP_KEYS: `t5k1:${KEY_1}` };
  assert.throws(() => backupSetup(env), /TEMPLATE_BACKUP_DIR/);
  assert.equal(backupSetup({ ...env, TEMPLATE_BACKUP_ALLOW_LOCAL: "1" }).store.kind, "local", "an explicit opt-in");
  assert.equal(backupSetup({ ...env, NODE_ENV: "test" }).store.kind, "local");
  const { code, row } = await archivedTemplate();
  await makeDue(row);
  const saved = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    const result = await purgeDue(pool, { dryRun: false });
    assert.equal(skippedOf(result, row)?.reason, "not_configured");
    assert.equal((await verifyBackups(pool)).configured, false);
  } finally {
    if (saved === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved;
  }
  assert.ok(fs.existsSync(primaryPath(row)), "the file is kept");
  assert.equal((await versionRow(code, "1.0")).status, "archived");
});

test("a corrupt copy is replaced from the intact primary, the old one kept, and the version can then be purged (I2)", async () => {
  const { code, row } = await archivedTemplate();
  const blob = fs.readFileSync(backupPath(row));
  blob[blob.length - 3] ^= 0xff;
  fs.writeFileSync(backupPath(row), blob);
  await makeDue(row);
  assert.equal(skippedOf(await purgeDue(pool, { dryRun: false }), row)?.reason, "decrypt_failed");
  const report = await verifyBackups(pool);
  assert.ok(report.rebackedUp.includes(row.id), JSON.stringify(report));
  const now = await versionRow(code, "1.0");
  assert.notEqual(now.backup_key, row.backup_key);
  assert.ok(now.backup_verified_at);
  assert.ok(fs.existsSync(backupPath(row)), "the old copy is never deleted (append-only)");
  assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM form_template_backups WHERE version_id = $1`, [row.id])).rows[0].n, 2);
  assert.ok((await purgeDue(pool, { dryRun: false })).purged.includes(row.id));
});

test("a copy under a retired key, or in another store than the one configured, is replaced; a purged version's copy is sealed again (I2)", async () => {
  const purgedOne = await archivedTemplate();
  await makeDue(purgedOne.row);
  assert.ok((await purgeDue(pool, { dryRun: false })).purged.includes(purgedOne.row.id));
  const moved = await archivedTemplate();
  await pool.query(`UPDATE form_template_backups SET store = 'bucket', location = 'an-old-bucket' WHERE object_key = $1`, [moved.row.backup_key]);
  assert.deepEqual(await verifyBackup(pool, moved.row.id, { record: false }), { ok: false, reason: "other_store" }, "read from where it was written, or not at all");
  const KEY_2 = crypto.randomBytes(32).toString("base64");
  process.env.TEMPLATE_BACKUP_KEYS = `t5k2:${KEY_2},t5k1:${KEY_1}`;
  try {
    const report = await verifyBackups(pool);
    assert.ok(report.rebackedUp.includes(moved.row.id), JSON.stringify(report));
    assert.ok(report.rekeyed.includes(purgedOne.row.id), "the purged version's only copy is sealed again from itself");
    const keyOf = async (id) =>
      (await pool.query(`SELECT b.key_id, b.store FROM form_template_backups b JOIN form_template_versions v ON v.backup_key = b.object_key WHERE v.id = $1`, [id])).rows[0];
    assert.deepEqual(await keyOf(purgedOne.row.id), { key_id: "t5k2", store: "local" });
    assert.deepEqual(await keyOf(moved.row.id), { key_id: "t5k2", store: "local" });
    process.env.TEMPLATE_BACKUP_KEYS = `t5k2:${KEY_2}`;
    assert.deepEqual(await verifyBackup(pool, purgedOne.row.id), { ok: true });
    // Restore still works from the new copy.
    const back = await call(ADMIN, "POST", `/api/templates/${purgedOne.code}/versions/1.0/restore`, { as: "archived", reason: "Needed again after the key change." });
    assert.equal(back.status, 200, JSON.stringify(back.body));
  } finally {
    process.env.TEMPLATE_BACKUP_KEYS = `t5k1:${KEY_1}`;
  }
});

test("deletion dates count from the Manila date of archiving (M3)", async () => {
  const { code, row } = await archivedTemplate();
  // 01:30 on 10 March in Manila is still 9 March in UTC.
  await pool.query(`UPDATE form_template_versions SET archived_at = TIMESTAMPTZ '2026-03-10 01:30+08' WHERE id = $1`, [row.id]);
  assert.equal((await call(ADMIN, "PUT", `/api/templates/${code}/settings`, { retention_days: 40 })).status, 200);
  assert.equal((await versionRow(code, "1.0")).purge_day, "2026-04-19", "10 March + 40 days, not 9 March + 40");
});

test("a version with an open row pinned to it is not purged (M5: checked under the lock)", async () => {
  const { code, row } = await archivedTemplate();
  await insertPinned(
    `INSERT INTO journals (student_id, week_start, activities, learnings, status, template_version_id) VALUES ('T5-STU-1', '2026-03-02', 'a', 'b', 'Returned', $1)`,
    [row.id]
  );
  await makeDue(row);
  const result = await purgeDue(pool, { dryRun: false });
  assert.equal(skippedOf(result, row)?.reason, "in_use");
  assert.equal((await versionRow(code, "1.0")).status, "archived");
  assert.ok(fs.existsSync(primaryPath(row)));
  await pool.query(`UPDATE journals SET status = 'Approved' WHERE template_version_id = $1`, [row.id]);
  assert.ok((await purgeDue(pool, { dryRun: false })).purged.includes(row.id));
});

test("admins are told once per version and reason, again when it changes or clears; never for a lock race (M6)", async () => {
  const { row } = await archivedTemplate();
  const first = await backupAlerts(pool, [{ id: row.id, reason: "missing" }], []);
  assert.deepEqual(first, { raised: [{ id: row.id, reason: "missing" }], cleared: [] });
  assert.deepEqual(await backupAlerts(pool, [{ id: row.id, reason: "missing" }], []), { raised: [], cleared: [] }, "the same condition the next night");
  assert.deepEqual((await backupAlerts(pool, [{ id: row.id, reason: "decrypt_failed" }], [])).raised, [{ id: row.id, reason: "decrypt_failed" }]);
  assert.deepEqual(await backupAlerts(pool, [], [row.id]), { raised: [], cleared: [row.id] });
  assert.deepEqual(await backupAlerts(pool, [], [row.id]), { raised: [], cleared: [] });
  for (const reason of ["changed", "legal_hold", "in_use"]) {
    assert.deepEqual(await backupAlerts(pool, [{ id: row.id, reason }], []), { raised: [], cleared: [] }, reason);
  }
});

// ---------------------------------------------------------------- review fix round 2 (N1, N2, N5)

const manifestCount = async (id) => (await pool.query(`SELECT COUNT(*)::int AS n FROM form_template_backups WHERE version_id = $1`, [id])).rows[0].n;

/** The local bucket, with its reads replaced (the copies made meanwhile still land in BUCKET). */
async function withReads(get, run) {
  const real = localBackupStore(BUCKET);
  useBackupStoreForTests({ ...real, get });
  try {
    return await run();
  } finally {
    useBackupStoreForTests(null);
  }
}

test("a failure a new copy cannot cure ('error', 'not_docx') makes no new copy, night after night (N1)", async () => {
  // A store that cannot be read (write-only credentials): every check answers 'error'.
  const { row } = await archivedTemplate();
  const before = await manifestCount(row.id);
  const reports = await withReads(
    async () => {
      throw new Error("AccessDenied");
    },
    async () => [await verifyBackups(pool), await verifyBackups(pool)]
  );
  for (const report of reports) {
    assert.ok(report.failed.some((f) => f.id === row.id && f.reason === "error"), JSON.stringify(report.failed));
    assert.ok(!report.rebackedUp.includes(row.id));
  }
  assert.equal(await manifestCount(row.id), before, "no new object, no new manifest row");

  // A recorded file the guard no longer passes: every copy of it fails the same way.
  const code = await newTemplate();
  const template = (await pool.query(`SELECT id FROM form_templates WHERE code = $1`, [code])).rows[0].id;
  const bytes = crypto.randomBytes(200);
  const sourceKey = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}.docx`;
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(uploads, sourceKey), bytes);
  const id = (
    await pool.query(
      `INSERT INTO form_template_versions (template_id, version, status, source_key, sha256, size_bytes, field_schema, change_summary, uploaded_by_kind, uploaded_by_id, archived_at, purge_after)
       VALUES ($1, '1.0', 'archived', $2, $3, $4, '[]', 'not a docx', 'admin', 'T5-ADM-1', NOW(), CURRENT_DATE + 30) RETURNING id`,
      [template, sourceKey, sha(bytes), bytes.length]
    )
  ).rows[0].id;
  const objectKey = `templates/${code}/1_0/${id}-${crypto.randomBytes(8).toString("hex")}.bin`;
  fs.mkdirSync(path.dirname(path.join(BUCKET, ...objectKey.split("/"))), { recursive: true });
  fs.writeFileSync(path.join(BUCKET, ...objectKey.split("/")), sealBackup({ versionId: id, sha256: sha(bytes) }, bytes).blob);
  await pool.query(
    `INSERT INTO form_template_backups (version_id, store, location, object_key, key_id, sha256, size_bytes) VALUES ($1, 'local', 'local', $2, 't5k1', $3, $4)`,
    [id, objectKey, sha(bytes), bytes.length]
  );
  await pool.query(`UPDATE form_template_versions SET backup_key = $2 WHERE id = $1`, [id, objectKey]);
  for (let night = 0; night < 2; night += 1) {
    const report = await verifyBackups(pool);
    assert.ok(report.failed.some((f) => f.id === id && f.reason === "not_docx"), JSON.stringify(report.failed));
  }
  assert.equal(await manifestCount(id), 1);
  assert.equal((await pool.query(`SELECT backup_key FROM form_template_versions WHERE id = $1`, [id])).rows[0].backup_key, objectKey);
});

test("backup_key moves to a new copy only after that copy passes its check (N2)", async () => {
  const { code, row } = await archivedTemplate();
  // Nothing can be read back: the current copy is 'missing' (curable), and so is the new one.
  const report = await withReads(async () => null, () => verifyBackups(pool));
  assert.ok(report.failed.some((f) => f.id === row.id), JSON.stringify(report));
  assert.ok(!report.rebackedUp.includes(row.id));
  const now = await versionRow(code, "1.0");
  assert.equal(now.backup_key, row.backup_key, "the pointer stays on the old copy");
  const rows = (await pool.query(`SELECT object_key, check_ok FROM form_template_backups WHERE version_id = $1 ORDER BY id`, [row.id])).rows;
  assert.equal(rows.length, 2, "the failed new copy is on record");
  assert.equal(rows[1].check_ok, false);
  // With reads back, the old copy is still good and the version purgeable.
  assert.deepEqual(await verifyBackup(pool, row.id), { ok: true });
  await makeDue(row);
  assert.ok((await purgeDue(pool, { dryRun: false })).purged.includes(row.id));
});

test("a local backup store is refused on Railway too, unless explicitly allowed (N5)", () => {
  const env = { RAILWAY_ENVIRONMENT: "staging", TEMPLATE_BACKUP_DIR: BUCKET, TEMPLATE_BACKUP_KEYS: `t5k1:${KEY_1}` };
  assert.throws(() => backupSetup(env), /TEMPLATE_BACKUP_DIR/);
  assert.equal(backupSetup({ ...env, TEMPLATE_BACKUP_ALLOW_LOCAL: "1" }).store.kind, "local");
});

// ---------------------------------------------------------------- review fix round 3 (R1)

test("a failed first copy is not tried again every night; after 7 days, or a new store, key or place, once more (R1)", async () => {
  const { row } = await archivedTemplate({ backup: false });
  const nothing = async () => null;
  const nights = await withReads(nothing, async () => [await verifyBackups(pool), await verifyBackups(pool)]);
  for (const report of nights) assert.ok(report.failed.some((f) => f.id === row.id && f.reason === "missing"), JSON.stringify(report.failed));
  assert.equal(await manifestCount(row.id), 1, "one attempt, not one a night");
  assert.equal((await pool.query(`SELECT backup_key FROM form_template_versions WHERE id = $1`, [row.id])).rows[0].backup_key, null);

  // A week later: one more attempt.
  await pool.query(`UPDATE form_template_backups SET created_at = NOW() - INTERVAL '8 days' WHERE version_id = $1`, [row.id]);
  await withReads(nothing, async () => [await verifyBackups(pool), await verifyBackups(pool)]);
  assert.equal(await manifestCount(row.id), 2);

  // A new key: one more attempt.
  const KEY_2 = crypto.randomBytes(32).toString("base64");
  process.env.TEMPLATE_BACKUP_KEYS = `t5k2:${KEY_2},t5k1:${KEY_1}`;
  try {
    await withReads(nothing, async () => [await verifyBackups(pool), await verifyBackups(pool)]);
    assert.equal(await manifestCount(row.id), 3);
  } finally {
    process.env.TEMPLATE_BACKUP_KEYS = `t5k1:${KEY_1}`;
  }
  // Another store or place (the last attempt was elsewhere): one more attempt, and with reads back it passes.
  await pool.query(`UPDATE form_template_backups SET location = 'an-old-bucket' WHERE version_id = $1`, [row.id]);
  const report = await verifyBackups(pool);
  assert.ok(report.backedUp.includes(row.id), JSON.stringify(report));
  assert.equal(await manifestCount(row.id), 4);
});

test("a failed new copy of a version that has a copy is not tried again every night either (R1)", async () => {
  const { row } = await archivedTemplate();
  fs.rmSync(backupPath(row));
  const before = await manifestCount(row.id);
  await withReads(async () => null, async () => [await verifyBackups(pool), await verifyBackups(pool)]);
  assert.equal(await manifestCount(row.id), before + 1);
});

// ---------------------------------------------------------------- carried into Task 6 (T5 N3)

test("a version with no good backup is told to the admins once over two nights of both jobs (T5 N3)", async () => {
  // No copy yet, due for deletion, and a store that cannot be read back (write-only credentials):
  // the purge answers 'no_backup' and the backup check another reason, night after night.
  const { row } = await archivedTemplate({ backup: false });
  await makeDue(row);
  const raised = [];
  const reasons = new Set();
  await withReads(
    async () => {
      throw new Error("AccessDenied");
    },
    async () => {
      for (let night = 0; night < 2; night += 1) {
        const purge = await purgeDue(pool, { dryRun: false });
        const purgeSkip = skippedOf(purge, row);
        assert.ok(purgeSkip, "kept, not purged");
        reasons.add(purgeSkip.reason);
        raised.push(...(await backupAlerts(pool, purge.skipped, purge.purged, "purge")).raised.filter((r) => r.id === row.id));
        const verify = await verifyBackups(pool);
        const verifyFail = verify.failed.find((f) => f.id === row.id);
        assert.ok(verifyFail, JSON.stringify(verify.failed));
        reasons.add(verifyFail.reason);
        const healthy = [...verify.verified, ...verify.backedUp, ...verify.rebackedUp, ...verify.rekeyed];
        raised.push(...(await backupAlerts(pool, verify.failed, healthy, "verify")).raised.filter((r) => r.id === row.id));
      }
    }
  );
  assert.ok(reasons.size >= 2, `the two jobs give two reasons (${[...reasons]}), the case this guards`);
  assert.equal(raised.length, 1, `told once, not every night: ${JSON.stringify(raised)}`);
  // The other order (the check first) is told once too.
  const other = (await archivedTemplate({ backup: false })).row;
  await pool.query(`UPDATE form_template_versions SET backup_alert = NULL, backup_alert_by = NULL WHERE id = $1`, [other.id]);
  const order = [];
  order.push(...(await backupAlerts(pool, [{ id: other.id, reason: "error" }], [], "verify")).raised);
  order.push(...(await backupAlerts(pool, [{ id: other.id, reason: "no_backup" }], [], "purge")).raised);
  order.push(...(await backupAlerts(pool, [{ id: other.id, reason: "error" }], [], "verify")).raised);
  assert.equal(order.length, 1, JSON.stringify(order));
  // A new reason from the backup check itself is still told (M6 unchanged).
  assert.equal((await backupAlerts(pool, [{ id: other.id, reason: "decrypt_failed" }], [], "verify")).raised.length, 1);
  // Cleared by either job when it is healthy again.
  assert.deepEqual((await backupAlerts(pool, [], [other.id], "purge")).cleared, [other.id]);
});

test("the test store hook and the local store are refused on any Railway environment (hardening)", () => {
  const env = { TEMPLATE_BACKUP_DIR: BUCKET, TEMPLATE_BACKUP_KEYS: `t5k1:${KEY_1}` };
  for (const name of ["RAILWAY_ENVIRONMENT", "RAILWAY_ENVIRONMENT_NAME", "RAILWAY_ENVIRONMENT_ID"]) {
    assert.throws(() => backupSetup({ ...env, [name]: "x" }), /TEMPLATE_BACKUP_DIR/, name);
    process.env[name] = "x";
    try {
      assert.throws(() => useBackupStoreForTests(localBackupStore(BUCKET)), /server/, name);
    } finally {
      delete process.env[name];
    }
  }
  const saved = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    assert.throws(() => useBackupStoreForTests(localBackupStore(BUCKET)), /server/);
  } finally {
    if (saved === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved;
  }
});

test("the admin-only reads are mapped to an admin permission (M7)", () => {
  for (const route of ["GET /api/templates/backups", "GET /api/templates/settings"]) {
    assert.deepEqual(permissionFor(route, "admin"), { resource: "template", action: "update" }, route);
  }
});

test("the purge and backup-verify jobs are known, and the API server schedules them", async () => {
  assert.ok(JOB_NAMES.includes("templates.purge"));
  assert.ok(JOB_NAMES.includes("templates.backup_verify"));
  const client = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await client.connect();
  try {
    let rows = [];
    for (let attempt = 0; attempt < 50 && rows.length < 2; attempt += 1) {
      rows = (
        await client
          .query(`SELECT name, cron FROM pgboss.schedule WHERE name IN ('templates.purge', 'templates.backup_verify') ORDER BY name`)
          .catch(() => ({ rows: [] }))
      ).rows;
      if (rows.length < 2) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    // 02:30 and 03:00 in Manila (UTC+8).
    assert.deepEqual(
      rows.map((r) => [r.name, r.cron]),
      [
        ["templates.backup_verify", "0 19 * * *"],
        ["templates.purge", "30 18 * * *"],
      ]
    );
  } finally {
    await client.end();
  }
});

// ---------------------------------------------------------------- Task 9: the purge dry run on the screen (carried T5)

test("purge preview: the admin sees what the next purge would remove and what it would keep, and nothing changes (Task 9)", async () => {
  const goes = await archivedTemplate();
  await makeDue(goes.row);
  const stays = await archivedTemplate({ backup: false });
  await makeDue(stays.row);
  // Fix round 1 N1: a due version with a good backup that an open row still uses is kept, as the real purge keeps it.
  const used = await archivedTemplate();
  await makeDue(used.row);
  await insertPinned(
    `INSERT INTO journals (student_id, week_start, activities, learnings, status, template_version_id) VALUES ('T5-STU-1', '2026-04-06', 'a', 'b', 'Returned', $1)`,
    [used.row.id]
  );
  const audits = (await pool.query(`SELECT COUNT(*)::int AS n FROM audit_log`)).rows[0].n;
  const answer = await call(ADMIN, "GET", "/api/templates/purge-preview");
  await pool.query(`DELETE FROM journals WHERE student_id = 'T5-STU-1' AND week_start = '2026-04-06'`);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.backup_configured, true);
  const removed = answer.body.would_remove.find((v) => v.code === goes.code);
  assert.ok(removed, "listed as what would go");
  assert.equal(removed.version, "1.0");
  assert.ok(removed.purge_after, "with its deletion date");
  const kept = answer.body.kept.find((v) => v.code === stays.code);
  assert.ok(kept, "the one with no backup is kept");
  assert.equal(kept.reason, "no_backup");
  assert.equal(answer.body.would_remove.some((v) => v.code === stays.code), false);
  const inUse = answer.body.kept.find((v) => v.code === used.code);
  assert.ok(inUse, "the one an open row uses is kept");
  assert.equal(inUse.reason, "in_use");
  assert.equal(answer.body.would_remove.some((v) => v.code === used.code), false);
  assert.equal((await versionRow(goes.code, "1.0")).status, "archived", "a dry run changes nothing");
  assert.ok(fs.existsSync(primaryPath(goes.row)));
  assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM audit_log`)).rows[0].n, audits);
  assert.equal((await call(DIRECTOR, "GET", "/api/templates/purge-preview")).status, 403);
  assert.equal((await call(COORDINATOR, "GET", "/api/templates/purge-preview")).status, 403);
  assert.deepEqual(permissionFor("GET /api/templates/purge-preview", "admin"), { resource: "template", action: "update" });
});
