// The organisation fixture for the Plan B tests (campuses, roles, scope).
//
// buildOrgFixture() makes what the tests need and returns the ids. It is safe
// to call twice (it finds what it made before) and safe beside api.test.cjs:
// every name and ID starts with "B-FX-" and everything is on campus AC, never
// on Lingayen (LN), where api.test.cjs works. Later tasks extend it.
//
// It talks to the database directly (DATABASE_PUBLIC_URL), as the seed does.
const { Client } = require("pg");
const bcrypt = require("bcryptjs");

const PREFIX = "B-FX-";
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

    return {
      campuses: { ln, ac },
      acCollegeId: college.id,
      acBsitId: bsitAc.id,
      lnBsitId: bsitLn?.id ?? null,
      acCoordinator: AC_COORDINATOR,
    };
  } finally {
    await db.end();
  }
}

module.exports = { buildOrgFixture, PREFIX };
