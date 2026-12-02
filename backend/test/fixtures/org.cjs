// The organisation fixture for the Plan B tests (campuses, roles, scope).
//
// buildOrgFixture() makes what the tests need and returns the ids. It is safe
// to call twice (it finds what it made before) and safe beside api.test.cjs:
// every name and ID starts with "B-FX-" and everything is on campus AC, never
// on Lingayen (LN), where api.test.cjs works. Later tasks extend it.
//
// Task 2 (role grants): AC trainees in three programs over two colleges, and
// coordinators with a campus, a college, a program, two programs, two
// campuses and no grant; a Director and an administrator, both inactive.
//
// It talks to the database directly (DATABASE_PUBLIC_URL), as the seed does.
const { Client } = require("pg");
const bcrypt = require("bcryptjs");

const PREFIX = "B-FX-";
const STAFF_PASSWORD = "BFxStaff123!";
const AC_COORDINATOR = {
  id: "26-AC-100",
  email: "b-fx-ac-coordinator@internet.test",
  password: "BFxCoordinator123!",
  name: `${PREFIX}AC Coordinator`,
};

async function buildOrgFixture() {
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  try {
    // Test files run in parallel and may build it at the same moment: one at a time.
    await db.query(`SELECT pg_advisory_lock(hashtext('B-FX org fixture'))`);
    const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
    const campus = async (code) => (await one(`SELECT id FROM campuses WHERE code = $1`, [code])).id;
    const ln = await campus("LN");
    const ac = await campus("AC");

    // One college and the program BSIT on AC. Lingayen already has its BSIT (migration 038).
    const college =
      (await one(`SELECT id FROM colleges WHERE campus_id = $1 AND name = $2`, [ac, `${PREFIX}College of Computing`])) ??
      (await one(`INSERT INTO colleges (name, short_name, campus_id) VALUES ($1, $2, $3) RETURNING id`, [`${PREFIX}College of Computing`, "B-FX-CCS", ac]));
    const bsitAc =
      (await one(`SELECT id FROM programs WHERE campus_id = $1 AND LOWER(short_code) = 'bsit'`, [ac])) ??
      (await one(`INSERT INTO programs (college_id, name, short_code) VALUES ($1, $2, 'BSIT') RETURNING id`, [college.id, `${PREFIX}BS Information Technology`]));
    const bsitLn = await one(`SELECT id FROM programs WHERE campus_id = $1 AND LOWER(short_code) = 'bsit'`, [ln]);

    // A coordinator whose staff ID says AC.
    await db.query(
      `INSERT INTO coordinators (coordinator_id, email, password, name, department, is_active, must_change_password)
       VALUES ($1, $2, $3, $4, 'B-FX', TRUE, FALSE)
       ON CONFLICT (coordinator_id) DO NOTHING`,
      [AC_COORDINATOR.id, AC_COORDINATOR.email, await bcrypt.hash(AC_COORDINATOR.password, 10), AC_COORDINATOR.name]
    );

    // Plan B Task 2: a second AC college and two more AC programs, one
    // trainee in each AC program, and one staff account per kind of grant.
    const arts =
      (await one(`SELECT id FROM colleges WHERE campus_id = $1 AND name = $2`, [ac, `${PREFIX}College of Arts`])) ??
      (await one(`INSERT INTO colleges (name, short_name, campus_id) VALUES ($1, $2, $3) RETURNING id`, [`${PREFIX}College of Arts`, "B-FX-CAS", ac]));
    const program = async (collegeId, code, name) =>
      (await one(`SELECT id FROM programs WHERE campus_id = $1 AND LOWER(short_code) = LOWER($2)`, [ac, code])) ??
      (await one(`INSERT INTO programs (college_id, name, short_code) VALUES ($1, $2, $3) RETURNING id`, [collegeId, `${PREFIX}${name}`, code]));
    const bscsAc = await program(college.id, "BFXCS", "BS Computer Science");
    const abAc = await program(arts.id, "BFXAB", "AB Communication");

    const trainees = { it: `${PREFIX}S-IT`, cs: `${PREFIX}S-CS`, ab: `${PREFIX}S-AB` };
    for (const [key, programId] of [["it", bsitAc.id], ["cs", bscsAc.id], ["ab", abAc.id]]) {
      await db.query(
        `INSERT INTO students (student_id, email, password, name, is_active, campus_id, program_id)
         VALUES ($1, $2, 'x', $3, TRUE, $4, $5)
         ON CONFLICT (student_id) DO NOTHING`,
        [trainees[key], `${trainees[key].toLowerCase()}@internet.test`, `${PREFIX}Trainee ${key.toUpperCase()}`, ac, programId]
      );
    }

    const hash = await bcrypt.hash(STAFF_PASSWORD, 4);
    const account = async (table, idColumn, id, active = true) => {
      await db.query(
        `INSERT INTO ${table} (${idColumn}, email, password, name, is_active, must_change_password)
         VALUES ($1, $2, $3, $4, $5, FALSE)
         ON CONFLICT (${idColumn}) DO NOTHING`,
        [id, `${id.toLowerCase()}@internet.test`, hash, `${PREFIX}${id}`, active]
      );
      return { id, email: `${id.toLowerCase()}@internet.test`, password: STAFF_PASSWORD };
    };
    // Exactly these live grants for the account (and role); others revoked.
    const grants = async (kind, id, role, wanted) => {
      const key = (scopeKind, scopeId) => `${scopeKind}:${scopeId ?? 0}`;
      const keep = new Set(wanted.map(([scopeKind, scopeId]) => key(scopeKind, scopeId)));
      const live = (await db.query(
        `SELECT id, scope_kind, scope_id FROM role_grants WHERE account_kind = $1 AND account_id = $2 AND role = $3 AND revoked_at IS NULL`,
        [kind, id, role]
      )).rows;
      for (const row of live) {
        if (!keep.has(key(row.scope_kind, row.scope_id))) {
          await db.query(`UPDATE role_grants SET revoked_at = NOW(), revoked_by = 'B-FX fixture' WHERE id = $1`, [row.id]);
        }
      }
      for (const [scopeKind, scopeId] of wanted) {
        if (live.some((row) => key(row.scope_kind, row.scope_id) === key(scopeKind, scopeId))) continue;
        await db.query(
          `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
           VALUES ($1, $2, $3, $4, $5, 'B-FX fixture', 'test fixture')`,
          [kind, id, role, scopeKind, scopeId]
        );
      }
    };

    const coordinators = {
      campus: { ...AC_COORDINATOR },
      college: await account("coordinators", "coordinator_id", `${PREFIX}COLLEGE`),
      program: await account("coordinators", "coordinator_id", `${PREFIX}PROGRAM`),
      twoPrograms: await account("coordinators", "coordinator_id", `${PREFIX}TWO`),
      none: await account("coordinators", "coordinator_id", `${PREFIX}NONE`),
      revoke: await account("coordinators", "coordinator_id", `${PREFIX}REVOKE`),
      twoCampuses: await account("coordinators", "coordinator_id", `${PREFIX}MULTI`),
    };
    const asCampus = await campus("AS");
    await grants("faculty", AC_COORDINATOR.id, "coordinator", [["campus", ac]]);
    await grants("faculty", coordinators.college.id, "coordinator", [["college", college.id]]);
    await grants("faculty", coordinators.program.id, "coordinator", [["program", bsitAc.id]]);
    await grants("faculty", coordinators.twoPrograms.id, "coordinator", [["program", bsitAc.id], ["program", abAc.id]]);
    await grants("faculty", coordinators.none.id, "coordinator", []);
    await grants("faculty", coordinators.revoke.id, "coordinator", [["program", bsitAc.id]]);
    await grants("faculty", coordinators.twoCampuses.id, "coordinator", [["campus", ac], ["campus", asCampus]]);
    // Inactive: an active Director or administrator changes what coordinators
    // may do (requireOffice, console.ts), and api.test.cjs runs beside this.
    const director = await account("directors", "director_id", `${PREFIX}DIRECTOR`, false);
    await grants("director", director.id, "director", [["system", null]]);
    const admin = await account("system_admins", "admin_id", `${PREFIX}ADMIN`, false);
    await grants("admin", admin.id, "admin", [["system", null]]);

    return {
      campuses: { ln, ac, as: asCampus },
      acCollegeId: college.id,
      acArtsCollegeId: arts.id,
      acBsitId: bsitAc.id,
      acBscsId: bscsAc.id,
      acAbId: abAc.id,
      lnBsitId: bsitLn?.id ?? null,
      acCoordinator: AC_COORDINATOR,
      trainees,
      coordinators,
      director,
      admin,
    };
  } finally {
    await db.end();
  }
}

module.exports = { buildOrgFixture, PREFIX };
