// Plan B Task 2: what migration 095 backfills, on a database of its own
// (migrate to 094, put accounts in, migrate 095), never the shared one.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, before, after } = require("node:test");
const { Client } = require("pg");

const backendDir = path.join(__dirname, "..");
const realMigrations = path.join(backendDir, "migrations");
const dbName = `internet_ojt_backfill_${process.pid}`;
const adminUrl = new URL(process.env.DATABASE_PUBLIC_URL);
adminUrl.pathname = "/postgres";
const testUrl = new URL(process.env.DATABASE_PUBLIC_URL);
testUrl.pathname = `/${dbName}`;
let dir;

async function run(url, sql, params = []) {
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows;
  } finally {
    await client.end();
  }
}

function migrate(upTo) {
  for (const file of fs.readdirSync(realMigrations)) {
    if (/^\d+_.+\.sql$/.test(file) && Number(file.slice(0, 3)) <= upTo && !fs.existsSync(path.join(dir, file))) {
      fs.copyFileSync(path.join(realMigrations, file), path.join(dir, file));
    }
  }
  const result = spawnSync("npm run -s db:migrate", {
    cwd: backendDir,
    env: { ...process.env, DATABASE_PUBLIC_URL: testUrl.toString(), MIGRATIONS_DIR: dir },
    shell: true,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
}

before(async () => {
  await run(adminUrl, `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await run(adminUrl, `CREATE DATABASE "${dbName}"`);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "backfill-"));
  fs.mkdirSync(path.join(dir, "down"));
  migrate(94);
  const college = (await run(testUrl, `SELECT id FROM colleges ORDER BY id LIMIT 1`))[0].id;
  await run(
    testUrl,
    `INSERT INTO coordinators (coordinator_id, email, password, name) VALUES ('BF-PLAIN', 'bf-plain@x.test', 'x', 'Plain'), ('BF-SCOPED', 'bf-scoped@x.test', 'x', 'Scoped');
     INSERT INTO coordinator_scopes (coordinator_id, college_id) VALUES ('BF-SCOPED', ${Number(college)});
     INSERT INTO directors (director_id, email, password, name, is_active) VALUES ('BF-DIR-ON', 'bf-on@x.test', 'x', 'On', TRUE), ('BF-DIR-OFF', 'bf-off@x.test', 'x', 'Off', FALSE);
     INSERT INTO system_admins (admin_id, email, password, name) VALUES ('BF-ADM', 'bf-adm@x.test', 'x', 'Admin');`
  );
  migrate(95);
});

after(async () => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  await run(adminUrl, `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
});

const grantsOf = (id) =>
  run(testUrl, `SELECT role, scope_kind, scope_id FROM role_grants WHERE account_id = $1 AND revoked_at IS NULL ORDER BY scope_kind`, [id]);

test("a director inactive at migration time has a live system grant, as does an active one", async () => {
  assert.deepEqual(await grantsOf("BF-DIR-OFF"), [{ role: "director", scope_kind: "system", scope_id: null }]);
  assert.deepEqual(await grantsOf("BF-DIR-ON"), [{ role: "director", scope_kind: "system", scope_id: null }]);
});

test("coordinators keep what they saw: scope rows become grants, none becomes Lingayen; the admin holds a system grant", async () => {
  const [ln] = await run(testUrl, `SELECT id FROM campuses WHERE code = 'LN'`);
  const [college] = await run(testUrl, `SELECT college_id FROM coordinator_scopes WHERE coordinator_id = 'BF-SCOPED'`);
  assert.deepEqual(await grantsOf("BF-PLAIN"), [{ role: "coordinator", scope_kind: "campus", scope_id: ln.id }]);
  assert.deepEqual(await grantsOf("BF-SCOPED"), [{ role: "coordinator", scope_kind: "college", scope_id: college.college_id }]);
  assert.deepEqual(await grantsOf("BF-ADM"), [{ role: "admin", scope_kind: "system", scope_id: null }]);
});

test("after 095 no trigger grants: a new account holds nothing until code grants it", async () => {
  await run(testUrl, `INSERT INTO directors (director_id, email, password, name) VALUES ('BF-DIR-NEW', 'bf-new@x.test', 'x', 'New')`);
  await run(testUrl, `INSERT INTO coordinators (coordinator_id, email, password, name) VALUES ('BF-NEW', 'bf-new-c@x.test', 'x', 'New')`);
  assert.deepEqual(await grantsOf("BF-DIR-NEW"), []);
  assert.deepEqual(await grantsOf("BF-NEW"), []);
});
