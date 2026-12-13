// Form template library: schema and the 24 official forms (Plan A, Task 2;
// design A sections 4 and 7; migrations 100-102 and templates/seed.ts).
//
// Reads the shared database (migrated and seeded by db:migrate). Every row
// this file writes is inside a transaction it rolls back, so nothing is left.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const { Client } = require("pg");
const os = require("node:os");
const { jsonRequest, login, authHeaders, coordinatorEmail, coordinatorPassword } = require("./helpers.cjs");
const { officialHeader, isoDate, documentTexts } = require("./helpers-docx.cjs");

require("tsx/cjs");
const { inspectDocx } = require("../src/templates/guard");
const { OJT_SETTINGS } = require("../src/services/ojtSettings");

const backendDir = path.join(__dirname, "..");
const seedDir = path.join(backendDir, "seed-templates");
const officialDir = path.join(backendDir, "..", "docs", "ojt-processes");
const manifest = JSON.parse(fs.readFileSync(path.join(seedDir, "MANIFEST.json"), "utf8"));
const uploads = path.resolve(process.env.PRIVATE_UPLOAD_DIR || path.join(backendDir, "private-uploads"));

async function withDb(fn) {
  const client = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Runs fn inside a transaction that is always rolled back. */
const inRollback = (fn) =>
  withDb(async (client) => {
    await client.query("BEGIN");
    try {
      return await fn(client);
    } finally {
      await client.query("ROLLBACK");
    }
  });

const seeded = () =>
  withDb(async (client) =>
    (
      await client.query(
        `SELECT t.code, t.title, t.audience, t.campus_id, v.id, v.version, v.status, v.psu_revision,
                to_char(v.psu_revision_date, 'YYYY-MM-DD') AS psu_revision_date,
                v.source_key, v.sha256, v.size_bytes, v.field_schema, v.purge_after
         FROM form_templates t JOIN form_template_versions v ON v.template_id = t.id
         WHERE t.code LIKE 'FM-AA-INT-%' ORDER BY t.code`
      )
    ).rows
  );

/** A template and a draft version of this file's own, inside the caller's transaction. */
async function ownTemplate(client, suffix) {
  const template = (
    await client.query(`INSERT INTO form_templates (code, title, audience) VALUES ($1, 'Task 2 test', '{student}') RETURNING id`, [`A-FX-T2-${suffix}`])
  ).rows[0].id;
  const version = async (v, status = "draft") =>
    (
      await client.query(
        `INSERT INTO form_template_versions (template_id, version, status, change_summary) VALUES ($1, $2, $3, 'test') RETURNING id`,
        [template, v, status]
      )
    ).rows[0].id;
  return { template, version };
}

const sqlError = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return null;
};

// ---------------------------------------------------------------- the files

test("MANIFEST lists the 24 official forms, one file each", () => {
  assert.equal(manifest.length, 24);
  assert.equal(new Set(manifest.map((m) => m.code)).size, 24);
  for (const entry of manifest) {
    assert.ok(fs.existsSync(path.join(seedDir, entry.file)), `${entry.file} is in seed-templates`);
    assert.ok(fs.existsSync(path.join(officialDir, entry.source)), `${entry.source} is in docs/ojt-processes`);
    assert.equal(entry.version, "1.0");
    assert.equal(entry.status, entry.code === "FM-AA-INT-10b" ? "archived" : "pending_approval");
    assert.ok(entry.title && Array.isArray(entry.audience) && entry.audience.length > 0, `${entry.code} title and audience`);
  }
});

test("MANIFEST revisions equal the official headers", () => {
  for (const entry of manifest) {
    const official = officialHeader(path.join(officialDir, entry.source));
    assert.equal(official.code, entry.code, `${entry.source} code`);
    assert.equal(entry.psu_revision, official.rev, `${entry.code} revision`);
    assert.equal(entry.psu_revision_date, isoDate(official.date), `${entry.code} date`);
    // The conversion left the page headers alone.
    assert.deepEqual(officialHeader(path.join(seedDir, entry.file)), official, `${entry.code} seed header`);
  }
});

test("every seed file passes the template guard", () => {
  for (const entry of manifest) {
    const result = inspectDocx(fs.readFileSync(path.join(seedDir, entry.file)));
    assert.equal(result.ok, true, `${entry.code}: ${result.detail}`);
  }
});

const SOURCES = /^(#|\/)?(student|deployment|company|department|supervisor|campus|term|input|weeks|days)(\.|$)/;
const LOOP_FIELDS = new Set(["date", "day", "hours"]);

test("placeholders sit whole in one run and name an allowed source", () => {
  for (const entry of manifest) {
    const texts = documentTexts(fs.readFileSync(path.join(seedDir, entry.file)));
    for (const text of texts) {
      assert.ok(!/[{}]{2}/.test(text.replace(/\{\{[^{}]+\}\}/g, "")), `${entry.code}: a split placeholder in "${text}"`);
      for (const [, tag] of text.matchAll(/\{\{([^{}]+)\}\}/g)) {
        assert.ok(SOURCES.test(tag) || LOOP_FIELDS.has(tag), `${entry.code}: {{${tag}}} names no allowed source`);
      }
    }
  }
});

test("the converted forms carry their key placeholders; constants are gone", () => {
  const text = (code) => documentTexts(fs.readFileSync(path.join(seedDir, `${code}.docx`))).join("");
  const fm15 = text("FM-AA-INT-15");
  assert.match(fm15, /\{\{campus\.coordinator_name\}\}/);
  assert.match(fm15, /\{\{campus\.ced_name\}\}/);
  assert.doesNotMatch(fm15, /LAZO|JUNIO/, "PR-071: no official's name typed in the body");
  for (const code of ["FM-AA-INT-03", "FM-AA-INT-13", "FM-AA-INT-15", "FM-AA-INT-17", "FM-AA-INT-19", "FM-AA-INT-01"]) {
    assert.match(text(code), /\{\{deployment\.required_hours\}\}/, `${code} hours from the deployment (D-07)`);
  }
  assert.doesNotMatch(text("FM-AA-INT-13"), /\b486\b/);
  assert.doesNotMatch(fm15, /\b400\b/);
  assert.match(text("FM-AA-INT-17"), /\{\{#days\}\}[\s\S]*\{\{\/days\}\}/);
  for (const code of ["FM-AA-INT-01", "FM-AA-INT-02", "FM-AA-INT-03", "FM-AA-INT-06", "FM-AA-INT-13", "FM-AA-INT-17", "FM-AA-INT-18", "FM-AA-INT-19", "FM-AA-INT-20"]) {
    assert.match(text(code), /\{\{campus\.name\}\}/, `${code} campus`);
  }
});

// ---------------------------------------------------------------- the database

test("24 templates seeded, none published", async () => {
  const rows = await seeded();
  assert.equal(rows.length, 24, "one version 1.0 each");
  assert.equal(rows.filter((r) => r.status === "published").length, 0);
  for (const entry of manifest) {
    const row = rows.find((r) => r.code === entry.code);
    assert.ok(row, `${entry.code} is seeded`);
    assert.equal(row.version, "1.0");
    assert.equal(row.status, entry.status, `${entry.code} status`);
    assert.equal(row.title, entry.title);
    assert.deepEqual(row.audience, entry.audience);
    assert.equal(row.campus_id, null, "for every campus");
    assert.equal(row.psu_revision, entry.psu_revision, `${entry.code} revision`);
    assert.equal(row.psu_revision_date, entry.psu_revision_date, `${entry.code} date`);
    assert.equal(row.purge_after, null, "nothing seeded is scheduled for deletion");
  }
});

/** The seeded rows once the server's start-up seeding has filled every file and field_schema (it runs just after listen). */
async function seededWithFiles() {
  let rows = [];
  for (let attempt = 0; attempt < 100; attempt += 1) {
    rows = await seeded();
    if (rows.length === 24 && rows.every((r) => r.sha256 && r.source_key && r.size_bytes && r.field_schema !== null)) return rows;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return rows;
}

const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

/** npm run templates:seed, with extra environment. */
const runSeeder = (env = {}) =>
  spawnSync("npm run -s templates:seed", { cwd: backendDir, env: { ...process.env, ...env }, shell: true, encoding: "utf8" });

test("the server stored each file in the private store with its hash, at start-up", async () => {
  for (const row of await seededWithFiles()) {
    const entry = manifest.find((m) => m.code === row.code);
    const bytes = fs.readFileSync(path.join(seedDir, entry.file));
    assert.match(row.source_key ?? "", /^\d+-[a-f0-9]{12}\.docx$/, `${row.code} random store key`);
    assert.equal(row.sha256, crypto.createHash("sha256").update(bytes).digest("hex"), `${row.code} sha256`);
    assert.equal(row.size_bytes, bytes.length, `${row.code} size`);
    const stored = fs.readFileSync(path.join(uploads, row.source_key));
    assert.ok(stored.equals(bytes), `${row.code} stored copy is the seed file`);
  }
});

test("the server filled each version's field_schema from its file, at start-up (Task 3)", async () => {
  const { parseFields } = require("../src/templates/fields");
  let rows = [];
  for (let attempt = 0; attempt < 100; attempt += 1) {
    rows = await seeded();
    if (rows.length === 24 && rows.every((r) => r.field_schema !== null)) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  for (const row of rows) {
    const entry = manifest.find((m) => m.code === row.code);
    assert.deepEqual(row.field_schema, parseFields(fs.readFileSync(path.join(seedDir, entry.file))), `${row.code} field_schema`);
  }
  assert.ok(rows.find((r) => r.code === "FM-AA-INT-17").field_schema.some((f) => f.name === "days" && f.type === "loop"));
  assert.deepEqual(rows.find((r) => r.code === "FM-AA-INT-05").field_schema, [], "a form with no placeholders has no fields");
});

test("seeding or migrating again changes nothing (the seeder is idempotent)", async () => {
  const before = await seededWithFiles();
  const seed = runSeeder();
  assert.equal(seed.status, 0, seed.stdout + seed.stderr);
  const migrate = spawnSync("npm run -s db:migrate", { cwd: backendDir, env: process.env, shell: true, encoding: "utf8" });
  assert.equal(migrate.status, 0, migrate.stderr);
  assert.deepEqual(await seeded(), before);
});

test("a stored file that has gone missing is stored again under the same key (C1)", async () => {
  const row = (await seededWithFiles()).find((r) => r.code === "FM-AA-INT-05");
  const stored = path.join(uploads, row.source_key);
  fs.rmSync(stored);
  const result = runSeeder();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /stored again/i);
  const after = (await seeded()).find((r) => r.code === "FM-AA-INT-05");
  assert.equal(after.source_key, row.source_key, "same key");
  assert.equal(after.sha256, row.sha256);
  assert.equal(sha(fs.readFileSync(stored)), row.sha256, "the file is back, byte for byte");
});

// On a database of its own: migrate does not store files (it may run where the
// file store is not mounted: Railway's pre-deploy); the seeder does, keeps
// going past a bad file, restores only what it can prove, never a purged file.
test("migrate leaves the files to the seeder; the seeder skips bad files, wrong files and purged versions", async () => {
  const dbName = `internet_ojt_templates_${process.pid}`;
  const adminUrl = new URL(process.env.DATABASE_PUBLIC_URL);
  adminUrl.pathname = "/postgres";
  const ownUrl = new URL(process.env.DATABASE_PUBLIC_URL);
  ownUrl.pathname = `/${dbName}`;
  const admin = async (text) => {
    const client = new Client({ connectionString: adminUrl.toString() });
    await client.connect();
    try {
      await client.query(text);
    } finally {
      await client.end();
    }
  };
  const own = async (text, params = []) => {
    const client = new Client({ connectionString: ownUrl.toString() });
    await client.connect();
    try {
      return (await client.query(text, params)).rows;
    } finally {
      await client.end();
    }
  };
  const store = fs.mkdtempSync(path.join(os.tmpdir(), "templates-store-"));
  const seeds = fs.mkdtempSync(path.join(os.tmpdir(), "templates-seed-"));
  const env = { DATABASE_PUBLIC_URL: ownUrl.toString(), PRIVATE_UPLOAD_DIR: store, SEED_TEMPLATES_DIR: seeds };
  const files = () =>
    own(`SELECT t.code, v.source_key, v.sha256 FROM form_templates t JOIN form_template_versions v ON v.template_id = t.id ORDER BY t.code`);
  await admin(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await admin(`CREATE DATABASE "${dbName}"`);
  try {
    for (const name of fs.readdirSync(seedDir)) fs.copyFileSync(path.join(seedDir, name), path.join(seeds, name));
    const migrate = spawnSync("npm run -s db:migrate", { cwd: backendDir, env: { ...process.env, ...env }, shell: true, encoding: "utf8" });
    assert.equal(migrate.status, 0, migrate.stderr);
    assert.ok((await files()).every((r) => r.source_key === null && r.sha256 === null), "db:migrate stores no file");
    assert.deepEqual(fs.readdirSync(store), []);

    // M1: one bad file is reported, the other 23 are stored.
    fs.writeFileSync(path.join(seeds, "FM-AA-INT-05.docx"), "not a word file");
    let result = runSeeder(env);
    assert.equal(result.status, 1, "the seeder reports a problem");
    assert.match(result.stdout + result.stderr, /FM-AA-INT-05/);
    let rows = await files();
    assert.equal(rows.filter((r) => r.sha256).length, 23);
    assert.equal(rows.find((r) => r.code === "FM-AA-INT-05").sha256, null);
    const fm05Schema = await own(`SELECT v.field_schema FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id WHERE t.code = 'FM-AA-INT-05'`);
    assert.equal(fm05Schema[0].field_schema, null, "no fields are read from a file that was refused");

    fs.copyFileSync(path.join(seedDir, "FM-AA-INT-05.docx"), path.join(seeds, "FM-AA-INT-05.docx"));
    result = runSeeder(env);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    rows = await files();
    assert.equal(rows.filter((r) => r.sha256).length, 24);
    // The fields come with the file: none while FM-05's file was refused, all once it is stored.
    const schemas = await own(`SELECT t.code, v.field_schema FROM form_templates t JOIN form_template_versions v ON v.template_id = t.id`);
    assert.ok(schemas.every((r) => Array.isArray(r.field_schema)), "every stored version has its field_schema");

    // A missing file whose seed file is not the recorded one is reported, not replaced.
    const fm05 = rows.find((r) => r.code === "FM-AA-INT-05");
    fs.rmSync(path.join(store, fm05.source_key));
    fs.copyFileSync(path.join(seedDir, "FM-AA-INT-06.docx"), path.join(seeds, "FM-AA-INT-05.docx"));
    result = runSeeder(env);
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, /FM-AA-INT-05[\s\S]*sha256/);
    assert.equal(fs.existsSync(path.join(store, fm05.source_key)), false, "a different file is never put under the key");

    // A purged version's file is gone on purpose: it is not put back.
    fs.copyFileSync(path.join(seedDir, "FM-AA-INT-05.docx"), path.join(seeds, "FM-AA-INT-05.docx"));
    await own(`UPDATE form_template_versions SET status = 'purged', purged_at = NOW() WHERE id = (SELECT v.id FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id WHERE t.code = 'FM-AA-INT-05')`);
    result = runSeeder(env);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(fs.existsSync(path.join(store, fm05.source_key)), false, "a purged version stays purged");
  } finally {
    await admin(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    fs.rmSync(store, { recursive: true, force: true });
    fs.rmSync(seeds, { recursive: true, force: true });
  }
});

test("published uniqueness holds", () =>
  inRollback(async (client) => {
    const { version } = await ownTemplate(client, "UNIQ");
    await version("1.0", "published");
    await version("1.1", "archived");
    const error = await sqlError(version("2.0", "published"));
    assert.equal(error?.code, "23505", "a second published version is refused");
  }));

test("a non-draft version cannot be edited", () =>
  inRollback(async (client) => {
    const [fm01] = (await client.query(`SELECT v.id FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id WHERE t.code = 'FM-AA-INT-01'`)).rows;
    for (const change of [
      `sha256 = repeat('0', 64)`,
      `source_key = '1-aaaaaaaaaaaa.docx'`,
      `version = '9.9'`,
      `size_bytes = 1`,
    ]) {
      await client.query("SAVEPOINT s");
      const error = await sqlError(client.query(`UPDATE form_template_versions SET ${change} WHERE id = $1`, [fm01.id]));
      assert.ok(error, `${change} is refused on a pending version`);
      assert.match(error.message, /cannot change/);
      await client.query("ROLLBACK TO SAVEPOINT s");
    }
    // field_schema is still NULL here (Task 3 fills it): see the own version below.
    // Status and approval columns may still move.
    await client.query(`UPDATE form_template_versions SET approval_reason = 'ok' WHERE id = $1`, [fm01.id]);

    const { version } = await ownTemplate(client, "IMMUT");
    const pending = await version("1.0", "pending_approval");
    // NULL to a value, exactly once (the seeder's path) ...
    await client.query(`UPDATE form_template_versions SET sha256 = repeat('a', 64), field_schema = '[]'::jsonb WHERE id = $1`, [pending]);
    // ... never value to another value, nor back to NULL.
    for (const change of [`sha256 = repeat('b', 64)`, `sha256 = NULL`, `field_schema = '[{}]'::jsonb`]) {
      await client.query("SAVEPOINT s");
      assert.ok(await sqlError(client.query(`UPDATE form_template_versions SET ${change} WHERE id = $1`, [pending])), change);
      await client.query("ROLLBACK TO SAVEPOINT s");
    }
    // M2: size_bytes follows the same rule.
    await client.query(`UPDATE form_template_versions SET size_bytes = 10 WHERE id = $1`, [pending]);
    await client.query("SAVEPOINT s");
    assert.ok(await sqlError(client.query(`UPDATE form_template_versions SET size_bytes = 11 WHERE id = $1`, [pending])), "size_bytes value to value");
    await client.query("ROLLBACK TO SAVEPOINT s");

    // I1, M5: a published or archived version is fixed, and cannot be sent back to draft to edit it.
    for (const status of ["published", "archived", "purged"]) {
      const fixed = await version(`3.${status.length}`, status);
      await client.query(`UPDATE form_template_versions SET sha256 = repeat('f', 64), size_bytes = 5 WHERE id = $1`, [fixed]);
      for (const change of [`sha256 = repeat('0', 64)`, `size_bytes = 6`, `version = '4.0'`, `status = 'draft'`, `status = 'draft', sha256 = repeat('0', 64)`]) {
        await client.query("SAVEPOINT s");
        const error = await sqlError(client.query(`UPDATE form_template_versions SET ${change} WHERE id = $1`, [fixed]));
        assert.ok(error, `${change} is refused on a ${status} version`);
        assert.match(error.message, /cannot/);
        await client.query("ROLLBACK TO SAVEPOINT s");
      }
    }
    // A pending version may go back to draft (sent back by the approver), and is then editable.
    await client.query(`UPDATE form_template_versions SET status = 'draft' WHERE id = $1`, [pending]);
    await client.query(`UPDATE form_template_versions SET sha256 = repeat('9', 64) WHERE id = $1`, [pending]);

    // A draft is free to change.
    const draft = await version("1.1");
    await client.query(`UPDATE form_template_versions SET sha256 = repeat('c', 64) WHERE id = $1`, [draft]);
    await client.query(`UPDATE form_template_versions SET sha256 = repeat('d', 64), version = '1.2' WHERE id = $1`, [draft]);
  }));

test("every submission table can name the template version it used; form_outputs logs generated forms", () =>
  inRollback(async (client) => {
    const tables = ["documents", "journals", "daily_reports", "final_evaluations", "student_feedback_forms", "overtime_requests", "site_visits", "hard_copies"];
    const { rows } = await client.query(
      `SELECT table_name, is_nullable FROM information_schema.columns WHERE column_name = 'template_version_id' AND table_name = ANY($1)`,
      [tables]
    );
    assert.deepEqual(rows.map((r) => r.table_name).sort(), [...tables].sort());
    assert.ok(rows.every((r) => r.is_nullable === "YES"));

    const [student] = (await client.query(`SELECT student_id FROM students LIMIT 1`)).rows;
    const [v] = (await client.query(`SELECT id FROM form_template_versions LIMIT 1`)).rows;
    if (student) {
      await client.query(`INSERT INTO form_outputs (student_id, version_id, sha256, format) VALUES ($1, $2, repeat('e', 64), 'pdf')`, [student.student_id, v.id]);
      await client.query("SAVEPOINT s");
      assert.ok(await sqlError(client.query(`INSERT INTO form_outputs (student_id, version_id, sha256, format) VALUES ($1, $2, repeat('e', 64), 'odt')`, [student.student_id, v.id])));
      await client.query("ROLLBACK TO SAVEPOINT s");
    }
  }));

test("template retention: 30 days by default, 7 to 365 allowed; the Director approves", async () => {
  const settings = await withDb(async (client) =>
    Object.fromEntries((await client.query(`SELECT key, value FROM ojt_settings WHERE key LIKE 'template_%'`)).rows.map((r) => [r.key, r.value]))
  );
  assert.equal(settings.template_retention_days, "30");
  assert.equal(settings.template_approver, "director");
  const retention = OJT_SETTINGS.template_retention_days;
  assert.equal(retention.fallback, 30);
  assert.equal(retention.read(6), null);
  assert.equal(retention.read(7), 7);
  assert.equal(retention.read(365), 365);
  assert.equal(retention.read(366), null);
  assert.equal(OJT_SETTINGS.template_approver.fallback, "director");
  // I2: not through the OJT rules route: only the IT Admin's template settings change these (Task 5).
  const coordinator = await login("coordinator", coordinatorEmail, coordinatorPassword);
  for (const [key, value] of [["template_retention_days", 60], ["template_approver", "director"]]) {
    const { response, body } = await jsonRequest(`/api/coordinator/ojt-settings/${key}`, {
      method: "PUT",
      headers: { ...authHeaders(coordinator.token), "Content-Type": "application/json" },
      body: JSON.stringify({ value }),
    });
    assert.equal(response.status, 403, `${key}: ${JSON.stringify(body)}`);
    // Other test files run at the same time and may briefly have an active Director, whose
    // office guard then refuses first; either refusal leaves the setting unchanged (checked below).
    assert.match(body.message, /IT Admin|OJT Director manages this now/);
  }
  const after = await withDb(async (client) => (await client.query(`SELECT value FROM ojt_settings WHERE key = 'template_retention_days'`)).rows[0].value);
  assert.equal(after, "30");
  await inRollback(async (client) => {
    const { template } = await ownTemplate(client, "RET");
    assert.ok(await sqlError(client.query(`UPDATE form_templates SET retention_days = 6 WHERE id = $1`, [template])), "a template's own retention is 7-365 too");
  });
});
