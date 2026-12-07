// Puts a library version of a university form in force for the form journeys
// (tests/forms.spec.ts), through the backend's own lifecycle code: the seeded v1.0
// approved by a Director made for the run, then v1.1 (the same file with the
// header's revision changed to "Rev. 9") uploaded by an administrator made for the
// run and approved. The Director is deactivated again at the end: while an active
// Director exists the coordinators lose the office's powers, which other journeys use.
//
//   node <backend>/node_modules/tsx/dist/cli.mjs tests/support/publish-form.cjs FM-AA-INT-17
//
// Options (Task 7 review I1, the pinned journey):
//   --only-first              approve v1.0 only, and print it
//   --reset-feedback=<id>     remove that trainee's feedback form first, so the next
//                             one is started on the version then in force
//
// Needs DATABASE_PUBLIC_URL (on localhost only: anything else is refused) and
// PRIVATE_UPLOAD_DIR as the API has them. Prints
// {"code","version","id","psu_revision"} of the version in force. Run again, it
// changes nothing.
const path = require("node:path");
const fs = require("node:fs");
const { createRequire } = require("node:module");

/**
 * Only a database on this machine, never from a server (Task 7 review I2): this script
 * makes an active Director, approves and publishes an official form with a changed
 * revision, and tells the faculty. A shell or .env still holding the Railway URL must
 * never get that. Refuses before anything is loaded or connected.
 */
function refuseUnlessLocal() {
  const stop = (why) => {
    console.error(`publish-form.cjs runs only against a database on this machine (${why}). Nothing was changed.`);
    process.exit(2);
  };
  if (process.env.NODE_ENV === "production") stop("NODE_ENV is production");
  const railway = Object.keys(process.env).find((name) => name.startsWith("RAILWAY_ENVIRONMENT"));
  if (railway) stop(`${railway} is set`);
  let host = "";
  try {
    host = new URL(process.env.DATABASE_PUBLIC_URL || "").hostname;
  } catch {
    stop("DATABASE_PUBLIC_URL is missing or not a URL");
  }
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) stop(`its host is ${host || "not named"}`);
}
refuseUnlessLocal();

const backend = path.resolve(__dirname, "..", "..", "..", "backend");
const fromBackend = createRequire(path.join(backend, "package.json"));
const { Pool } = fromBackend("pg");
const { unzipSync, zipSync, strFromU8, strToU8 } = fromBackend("fflate");
const lifecycle = require(path.join(backend, "src", "templates", "lifecycle.ts"));
const { seedTemplateFiles } = require(path.join(backend, "src", "templates", "seed.ts"));

const args = process.argv.slice(2);
const code = args.find((arg) => !arg.startsWith("--")) || "FM-AA-INT-17";
const onlyFirst = args.includes("--only-first");
const resetFeedback = (args.find((arg) => arg.startsWith("--reset-feedback=")) || "").slice("--reset-feedback=".length);
const REVISION = "Rev. 9";
const DIRECTOR = "E2E-T7-DIR";
const ADMIN = "E2E-T7-ADM";
const REASON = "End-to-end journey of the form library.";

/** The seed file with its header's revision number changed ("Rev. " then "1" in the next run). */
function withRevision(bytes) {
  const files = unzipSync(bytes);
  for (const name of Object.keys(files)) {
    if (!/^word\/header\d*\.xml$/.test(name)) continue;
    const xml = strFromU8(files[name]);
    files[name] = strToU8(xml.replace(/(Rev\. <\/w:t>[\s\S]*?<w:t[^>]*>)\d+(<\/w:t>)/, `$1${REVISION.slice(5)}$2`));
  }
  return zipSync(files);
}

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_PUBLIC_URL });
  const director = { db: pool, actor: { role: "director", id: DIRECTOR } };
  const admin = { db: pool, actor: { role: "admin", id: ADMIN } };
  const row = async (version) =>
    (
      await pool.query(
        `SELECT v.id, v.version, v.status, v.psu_revision FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id WHERE t.code = $1 AND v.version = $2`,
        [code, version]
      )
    ).rows[0];
  try {
    await seedTemplateFiles(pool);
    await pool.query(
      `INSERT INTO directors (director_id, email, password, name, is_active, must_change_password)
       VALUES ($1, 'e2e-t7-director@demo.invalid', 'x', 'Made Up Director', TRUE, FALSE)
       ON CONFLICT (director_id) DO UPDATE SET is_active = TRUE`,
      [DIRECTOR]
    );
    await pool.query(
      `INSERT INTO system_admins (admin_id, email, password, name, must_change_password)
       VALUES ($1, 'e2e-t7-admin@demo.invalid', 'x', 'Made Up Administrator', FALSE) ON CONFLICT (admin_id) DO NOTHING`,
      [ADMIN]
    );
    if (resetFeedback) await pool.query(`DELETE FROM student_feedback_forms WHERE student_id = $1`, [resetFeedback]);
    const approve = (r) => lifecycle.approveVersion(director, r.id, { confirmText: `PUBLISH ${code} v${r.version}`, reason: REASON });
    const first = await row("1.0");
    if (first.status === "pending_approval") await approve(first);
    if (onlyFirst) {
      const now = await row("1.0");
      process.stdout.write(JSON.stringify({ code, version: now.version, id: now.id, status: now.status, psu_revision: now.psu_revision }));
      return;
    }
    if (!(await row("1.1"))) {
      const seed = JSON.parse(fs.readFileSync(path.join(backend, "seed-templates", "MANIFEST.json"), "utf8")).find((m) => m.code === code);
      const bytes = withRevision(fs.readFileSync(path.join(backend, "seed-templates", seed.file)));
      const draft = await lifecycle.uploadVersion(admin, code, bytes, { version: "1.1", changeSummary: "The revision number in the header (end-to-end journey)." });
      await lifecycle.submitVersion(admin, draft.id);
    }
    const next = await row("1.1");
    if (next.status === "pending_approval") await approve(next);
    const now = await row("1.1");
    process.stdout.write(JSON.stringify({ code, version: now.version, id: now.id, status: now.status, psu_revision: now.psu_revision }));
  } finally {
    await pool.query(`UPDATE directors SET is_active = FALSE WHERE director_id = $1`, [DIRECTOR]).catch(() => undefined);
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
