const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, before, after } = require("node:test");
const { Client } = require("pg");

const backendDir = path.join(__dirname, "..");
const realMigrations = path.join(backendDir, "migrations");

// These tests migrate and roll back, so they use their own database and
// never touch the one the API and the other test files share.
const dbName = `internet_ojt_migrations_${process.pid}`;
const adminUrl = new URL(process.env.DATABASE_PUBLIC_URL);
adminUrl.pathname = "/postgres";
const testUrl = new URL(process.env.DATABASE_PUBLIC_URL);
testUrl.pathname = `/${dbName}`;
let baseDir;

async function admin(sql) {
  const client = new Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

before(async () => {
  await admin(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await admin(`CREATE DATABASE "${dbName}"`);
  // Only the migrations that exist today (001-093), so "nothing to undo"
  // stays true after later workstreams add 094 and up to backend/migrations.
  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "migrations-base-"));
  for (const file of fs.readdirSync(realMigrations)) {
    if (/^\d+_.+\.sql$/.test(file) && Number(file.slice(0, 3)) <= 93) {
      fs.copyFileSync(path.join(realMigrations, file), path.join(baseDir, file));
    }
  }
  fs.mkdirSync(path.join(baseDir, "down"));
  const result = npm("db:migrate", baseDir);
  assert.equal(result.status, 0, result.stderr);
});

after(async () => {
  if (baseDir) fs.rmSync(baseDir, { recursive: true, force: true });
  await admin(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
});

function npm(args, migrationsDir) {
  const env = { ...process.env, DATABASE_PUBLIC_URL: testUrl.toString() };
  env.MIGRATIONS_DIR = migrationsDir;
  return spawnSync(`npm run -s ${args}`, {
    cwd: backendDir,
    env,
    shell: true,
    encoding: "utf8",
  });
}

async function withDb(fn) {
  const client = new Client({ connectionString: testUrl.toString() });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

const applied = (client) =>
  client
    .query("SELECT filename FROM schema_migrations ORDER BY filename")
    .then((r) => r.rows.map((row) => row.filename));

function makeProbeDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "migrations-"));
  for (const file of fs.readdirSync(baseDir)) {
    if (/\.sql$/.test(file)) fs.copyFileSync(path.join(baseDir, file), path.join(dir, file));
  }
  fs.writeFileSync(path.join(dir, "999_probe.sql"), "CREATE TABLE probe_rollback (id INT);\n");
  fs.mkdirSync(path.join(dir, "down"));
  return dir;
}

const writeProbeDown = (dir) =>
  fs.writeFileSync(path.join(dir, "down", "999_probe.down.sql"), "DROP TABLE probe_rollback;\n");

test("rollback refuses below 093 and without a down file", async () => {
  const before = await withDb(applied);
  const below = npm("db:rollback -- --to 092", baseDir);
  assert.equal(below.status, 1);
  assert.match(below.stderr, /093/);
  assert.deepEqual(await withDb(applied), before);

  const dir = makeProbeDir();
  try {
    const up = npm("db:migrate", dir);
    assert.equal(up.status, 0, up.stderr);
    const withProbe = await withDb(applied);
    assert.ok(withProbe.includes("999_probe.sql"));

    const refused = npm("db:rollback -- --to 093", dir);
    assert.equal(refused.status, 1);
    assert.deepEqual(await withDb(applied), withProbe);

    // Clean up: give it a down file and roll back.
    writeProbeDown(dir);
    const down = npm("db:rollback -- --to 093", dir);
    assert.equal(down.status, 0, down.stderr);
    assert.deepEqual(await withDb(applied), before);
    assert.equal(await withDb((c) => c.query("SELECT to_regclass('probe_rollback') AS t").then((r) => r.rows[0].t)), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("up, down, up leaves the same schema", async () => {
  const dir = makeProbeDir();
  writeProbeDown(dir);
  const exists = () =>
    withDb((c) => c.query("SELECT to_regclass('probe_rollback') AS t").then((r) => r.rows[0].t));
  try {
    assert.equal(npm("db:migrate", dir).status, 0);
    assert.equal(await exists(), "probe_rollback");
    const down = npm("db:rollback -- --to 093", dir);
    assert.equal(down.status, 0, down.stderr);
    assert.equal(await exists(), null);
    assert.ok(!(await withDb(applied)).includes("999_probe.sql"));
    assert.equal(npm("db:migrate", dir).status, 0);
    assert.equal(await exists(), "probe_rollback");
    assert.equal(npm("db:rollback -- --to 093", dir).status, 0);
    assert.equal(await exists(), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("rollback to 093 with nothing to undo exits 0", async () => {
  const before = await withDb(applied);
  const result = npm("db:rollback -- --to 093", baseDir);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await withDb(applied), before);
});
