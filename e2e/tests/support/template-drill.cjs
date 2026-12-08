// The form template drill's server-side steps (tests/templates-drill.spec.ts, Plan A Task 10):
// what the drill cannot do through a screen because it is a nightly job or a passage of time.
//
//   node <backend>/node_modules/tsx/dist/cli.mjs tests/support/template-drill.cjs <command> [args]
//
// Commands (each prints one line of JSON):
//   state <code>               every version of the form: id, version, status, sha256, purged_at,
//                              whether its primary file is on disk, and how many backup copies it has;
//                              plus how many files the private store holds
//   age <code> <version>       the retention time passes for that archived version: the backup check
//                              job runs once, then its deletion date becomes yesterday (Manila), as the
//                              API tests do (templates-backup.test.cjs makeDue)
//   purge                      the nightly purge job, once, for real (purgeDue, dryRun false)
//
// Needs DATABASE_PUBLIC_URL (on localhost only: anything else is refused), PRIVATE_UPLOAD_DIR,
// TEMPLATE_BACKUP_DIR and TEMPLATE_BACKUP_KEYS, as the API has them.
const path = require("node:path");
const fs = require("node:fs");
const { createRequire } = require("node:module");

const backend = path.resolve(__dirname, "..", "..", "..", "backend");
const fromBackend = createRequire(path.join(backend, "package.json"));

/**
 * Only a database on this machine, never from a server: this script ages and purges form files.
 * Same guard as publish-form.cjs (Task 7 review I2, N5): the host pg will really connect to.
 */
function refuseUnlessLocal() {
  const stop = (why) => {
    console.error(`template-drill.cjs runs only against a database on this machine (${why}). Nothing was changed.`);
    process.exit(2);
  };
  if (process.env.NODE_ENV === "production") stop("NODE_ENV is production");
  const railway = Object.keys(process.env).find((name) => name.startsWith("RAILWAY_ENVIRONMENT"));
  if (railway) stop(`${railway} is set`);
  const url = process.env.DATABASE_PUBLIC_URL || "";
  if (!url) stop("DATABASE_PUBLIC_URL is missing");
  let target;
  try {
    target = fromBackend("pg-connection-string").parse(url);
  } catch {
    stop("DATABASE_PUBLIC_URL is not a connection string");
  }
  const LOCAL = ["localhost", "127.0.0.1", "::1", "[::1]"];
  const host = target.host || process.env.PGHOST || "localhost";
  if (!LOCAL.includes(host)) stop(`its host is ${host}`);
  if (target.hostaddr && !LOCAL.includes(target.hostaddr)) stop(`its hostaddr is ${target.hostaddr}`);
}
refuseUnlessLocal();

const { Pool } = fromBackend("pg");
const { purgeDue, verifyBackups } = require(path.join(backend, "src", "templates", "retention.ts"));
const { readPrivateFile } = require(path.join(backend, "src", "services", "privateFileStore.ts"));

function countFiles(dir) {
  if (!dir || !fs.existsSync(dir)) return 0;
  let n = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    n += entry.isDirectory() ? countFiles(path.join(dir, entry.name)) : 1;
  }
  return n;
}

async function onDisk(sourceKey) {
  if (!sourceKey) return false;
  try {
    await readPrivateFile(sourceKey);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const [command, code, version] = process.argv.slice(2);
  const pool = new Pool({ connectionString: process.env.DATABASE_PUBLIC_URL });
  try {
    if (command === "state") {
      const rows = (
        await pool.query(
          `SELECT v.id, v.version, v.status, v.sha256, v.source_key, v.purged_at, v.purge_after, v.change_summary,
                  (SELECT COUNT(*)::int FROM form_template_backups b WHERE b.version_id = v.id) AS copies
             FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id
            WHERE t.code = $1 ORDER BY v.id`,
          [code]
        )
      ).rows;
      const versions = [];
      for (const row of rows) {
        const { source_key, ...rest } = row;
        versions.push({ ...rest, file_on_disk: await onDisk(source_key) });
      }
      process.stdout.write(JSON.stringify({ code, versions, private_files: countFiles(process.env.PRIVATE_UPLOAD_DIR) }));
      return;
    }
    if (command === "age") {
      const verify = await verifyBackups(pool);
      if (!verify.configured) throw new Error("age: no template backup store is configured (TEMPLATE_BACKUP_DIR, TEMPLATE_BACKUP_KEYS).");
      const aged = await pool.query(
        `UPDATE form_template_versions v SET purge_after = ((NOW() AT TIME ZONE 'Asia/Manila')::date) - 1
           FROM form_templates t
          WHERE t.id = v.template_id AND t.code = $1 AND v.version = $2 AND v.status = 'archived'
          RETURNING v.id, v.version, v.purge_after, v.backup_verified_at`,
        [code, version]
      );
      if (aged.rowCount !== 1) throw new Error(`age: ${code} v${version} is not an archived version.`);
      process.stdout.write(JSON.stringify({ aged: aged.rows[0] }));
      return;
    }
    if (command === "purge") {
      process.stdout.write(JSON.stringify(await purgeDue(pool, { dryRun: false })));
      return;
    }
    throw new Error(`Unknown command "${command}". Use state <code>, age <code> <version> or purge.`);
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
