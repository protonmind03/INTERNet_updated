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
const { sealBackup, verifyBackup } = require("../src/templates/backup.ts");
const { purgeDue, verifyBackups } = require("../src/templates/retention.ts");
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
  const expected = (await pool.query(`SELECT to_char((archived_at AT TIME ZONE 'UTC')::date + 14, 'YYYY-MM-DD') AS d FROM form_template_versions WHERE id = $1`, [row.id])).rows[0].d;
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
  const expected = (await pool.query(`SELECT to_char((archived_at AT TIME ZONE 'UTC')::date + 30, 'YYYY-MM-DD') AS d FROM form_template_versions WHERE id = $1`, [row.id])).rows[0].d;
  assert.equal(archived.purge_after, expected);
  assert.equal(archived.legal_hold, false);
  assert.equal(archived.has_backup, true);
  assert.ok(archived.backup_verified_at);
  assert.equal(archived.backup_key, undefined, "the store key is not shown in the history");
});

test("the verify job backs up what was missed and reports a broken copy; an old key still reads", async () => {
  const { code, row } = await archivedTemplate({ backup: false });
  const broken = await archivedTemplate();
  fs.writeFileSync(backupPath(broken.row), Buffer.from("not a backup"));
  const old = await archivedTemplate();
  // Rotate: a new key is current, the old one stays for reading.
  const KEY_2 = crypto.randomBytes(32).toString("base64");
  process.env.TEMPLATE_BACKUP_KEYS = `t5k2:${KEY_2},t5k1:${KEY_1}`;
  try {
    const report = await verifyBackups(pool);
    assert.ok(report.backedUp.includes(row.id), JSON.stringify(report));
    assert.ok(report.failed.some((f) => f.id === broken.row.id));
    const now = await versionRow(code, "1.0");
    assert.ok(now.backup_key && now.backup_verified_at);
    assert.equal((await pool.query(`SELECT key_id FROM form_template_backups WHERE version_id = $1`, [row.id])).rows[0].key_id, "t5k2");
    process.env.TEMPLATE_BACKUP_KEYS = `t5k2:${KEY_2}`;
    assert.deepEqual(await verifyBackup(pool, old.row.id), { ok: false, reason: "key_unknown" });
    process.env.TEMPLATE_BACKUP_KEYS = `t5k2:${KEY_2},t5k1:${KEY_1}`;
    assert.deepEqual(await verifyBackup(pool, old.row.id), { ok: true });
  } finally {
    process.env.TEMPLATE_BACKUP_KEYS = `t5k1:${KEY_1}`;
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
