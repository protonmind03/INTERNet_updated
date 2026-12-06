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
// Task 3 (permission matrix): sign-in for two trainees, two AC companies
// with two supervisors each, a Lingayen company with one supervisor and
// no trainee, and records to decide (see below).
//
// Task 4 (scope holes, idor.test.cjs): its own people, so its writes never
// meet the permission probes': company IDOR on AC with supervisors I1 (two
// interns: I-IT in BSIT, I-AB in AB) and I2 (none), and company IDOR-LN on
// Lingayen with supervisor ILN and no trainee. Their ids are not "B-FX-S-",
// so the lists other tests read (q=B-FX-S-) do not change.
//
// It talks to the database directly (DATABASE_PUBLIC_URL), as the seed does.
const { Client } = require("pg");
const bcrypt = require("bcryptjs");

const PREFIX = "B-FX-";
const STAFF_PASSWORD = "BFxStaff123!";
const TRAINEE_PASSWORD = "BFxTrainee123!";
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
    // Task 4's own (idor.test.cjs), on the same footing.
    const idorTrainees = { it: `${PREFIX}I-IT`, ab: `${PREFIX}I-AB` };
    // A new student joins the running term (trigger, migration 021). These
    // stay in no term, made and taken out in one transaction, so no other
    // test file ever sees them in one (api.test.cjs counts its term's trainees).
    await db.query("BEGIN");
    for (const [id, label, programId] of [
      [trainees.it, "IT", bsitAc.id],
      [trainees.cs, "CS", bscsAc.id],
      [trainees.ab, "AB", abAc.id],
      [idorTrainees.it, "I-IT", bsitAc.id],
      [idorTrainees.ab, "I-AB", abAc.id],
    ]) {
      await db.query(
        `INSERT INTO students (student_id, email, password, name, is_active, campus_id, program_id)
         VALUES ($1, $2, 'x', $3, TRUE, $4, $5)
         ON CONFLICT (student_id) DO NOTHING`,
        [id, `${id.toLowerCase()}@internet.test`, `${PREFIX}Trainee ${label}`, ac, programId]
      );
    }
    await db.query(`UPDATE students SET term_id = NULL WHERE student_id = ANY($1::text[]) AND term_id IS NOT NULL`, [
      [...Object.values(trainees), ...Object.values(idorTrainees)],
    ]);
    await db.query("COMMIT");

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
      // A coordinator holding a system grant (every campus): may revise the shared FM-13 form (Plan B Task 9).
      system: await account("coordinators", "coordinator_id", `${PREFIX}SYSTEM`),
    };
    const asCampus = await campus("AS");
    await grants("faculty", AC_COORDINATOR.id, "coordinator", [["campus", ac]]);
    await grants("faculty", coordinators.college.id, "coordinator", [["college", college.id]]);
    await grants("faculty", coordinators.program.id, "coordinator", [["program", bsitAc.id]]);
    await grants("faculty", coordinators.twoPrograms.id, "coordinator", [["program", bsitAc.id], ["program", abAc.id]]);
    await grants("faculty", coordinators.none.id, "coordinator", []);
    await grants("faculty", coordinators.revoke.id, "coordinator", [["program", bsitAc.id]]);
    await grants("faculty", coordinators.twoCampuses.id, "coordinator", [["campus", ac], ["campus", asCampus]]);
    await grants("faculty", coordinators.system.id, "coordinator", [["system", null]]);
    // Inactive: an active Director or administrator changes what coordinators
    // may do (requireOffice, console.ts), and api.test.cjs runs beside this.
    const director = await account("directors", "director_id", `${PREFIX}DIRECTOR`, false);
    await grants("director", director.id, "director", [["system", null]]);
    const admin = await account("system_admins", "admin_id", `${PREFIX}ADMIN`, false);
    await grants("admin", admin.id, "admin", [["system", null]]);

    // Plan B Task 3 (permission matrix): the IT and CS trainees can sign in;
    // two AC companies (A, B), each with two supervisors; A1 supervises the
    // IT trainee, B1 the CS trainee. Each trainee has one finished attendance
    // log and one weekly report, put back to "waiting" on every call, so a
    // test that decides them can run again. The links are put back too: a
    // test that moves a trainee calls this again to undo it.
    const traineeHash = await bcrypt.hash(TRAINEE_PASSWORD, 4);
    const company = async (letter, campusId = ac) => {
      const name = `${PREFIX}Company ${letter}`;
      const row =
        (await one(`SELECT id FROM companies WHERE LOWER(TRIM(name)) = LOWER($1)`, [name])) ??
        (await one(`INSERT INTO companies (name, address, is_active) VALUES ($1, 'B-FX Street, Alaminos', TRUE) RETURNING id`, [name]));
      // A new company is linked to Lingayen by a trigger (094): each is on its one campus only.
      // Link first, then unlink: never a moment with no campus (org.test.cjs reads that beside this).
      await db.query(`INSERT INTO company_campuses (company_id, campus_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [row.id, campusId]);
      await db.query(`DELETE FROM company_campuses WHERE company_id = $1 AND campus_id <> $2`, [row.id, campusId]);
      return { id: row.id, name };
    };
    // A and B on AC; LN on Lingayen, outside every AC grant, with a
    // supervisor and no trainee: the probes that reach outside the scope
    // touch only these, never the seed's (api.test.cjs works on those).
    const companies = {
      a: await company("A"),
      b: await company("B"),
      ln: await company("LN", ln),
      idor: await company("IDOR"),
      idorLn: await company("IDOR-LN", ln),
    };
    const supervisor = async (key, placed) => {
      const made = await account("supervisors", "supervisor_id", `${PREFIX}SUP-${key}`);
      await db.query(
        // A verified supervisor who may sign (Plan B Task 9); a test that suspends or strips one calls the fixture again to undo it.
        `UPDATE supervisors SET company_id = $2, company = $3, is_active = TRUE, password = $4, must_change_password = FALSE,
                can_sign = TRUE, authority_ref = 'B-FX letter', job_title = COALESCE(NULLIF(job_title, ''), 'B-FX Supervisor'),
                esignature_path = COALESCE(esignature_path, 'seed:b-fx-specimen'), verification_status = 'verified'
         WHERE supervisor_id = $1`,
        [made.id, placed.id, placed.name, hash]
      );
      return made;
    };
    const supervisors = {
      a1: await supervisor("A1", companies.a),
      a2: await supervisor("A2", companies.a),
      b1: await supervisor("B1", companies.b),
      b2: await supervisor("B2", companies.b),
      ln: await supervisor("LN", companies.ln),
      i1: await supervisor("I1", companies.idor),
      i2: await supervisor("I2", companies.idor),
      iLn: await supervisor("ILN", companies.idorLn),
    };
    const place = [
      ["it", trainees.it, "IT", companies.a, supervisors.a1],
      ["cs", trainees.cs, "CS", companies.b, supervisors.b1],
      ["iIt", idorTrainees.it, "I-IT", companies.idor, supervisors.i1],
      ["iAb", idorTrainees.ab, "I-AB", companies.idor, supervisors.i1],
    ];
    const records = {};
    for (const [key, studentId, label, placed, by] of place) {
      await db.query(
        `UPDATE students SET password = $2, must_change_password = FALSE, is_active = TRUE,
                company_id = $3, company = $4, supervisor_id = $5, name = $6, email = $7
         WHERE student_id = $1`,
        [studentId, traineeHash, placed.id, placed.name, by.id, `${PREFIX}Trainee ${label}`, `${studentId.toLowerCase()}@internet.test`]
      );
      await db.query(
        `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status)
         VALUES ($1, '2026-01-05', '2026-01-05 08:00', '2026-01-05 17:00', 8, 'Pending')
         ON CONFLICT (student_id, date) DO UPDATE
           SET status = 'Pending', verified_by = NULL, verifier_role = NULL, verified_at = NULL, review_notes = NULL`,
        [studentId]
      );
      await db.query(
        `INSERT INTO journals (student_id, week_start, activities, learnings, status)
         VALUES ($1, '2026-01-05', 'B-FX activities of the week', 'B-FX learnings of the week', 'Submitted')
         ON CONFLICT (student_id, week_start) DO UPDATE
           SET status = 'Submitted', review_notes = NULL, reviewed_by_supervisor_id = NULL, reviewed_at = NULL,
               instructor_reviewed_by = NULL, instructor_reviewed_at = NULL, instructor_notes = NULL`,
        [studentId]
      );
      records[key] = {
        attendanceId: (await one(`SELECT id FROM attendance WHERE student_id = $1 AND date = '2026-01-05'`, [studentId])).id,
        journalId: (await one(`SELECT id FROM journals WHERE student_id = $1 AND week_start = '2026-01-05'`, [studentId])).id,
      };
    }

    return {
      companies,
      supervisors,
      records,
      traineeLogins: Object.fromEntries(
        Object.entries(trainees).map(([key, id]) => [key, { id, email: `${id.toLowerCase()}@internet.test`, password: TRAINEE_PASSWORD }])
      ),
      idorTrainees,
      idorLogins: Object.fromEntries(
        Object.entries(idorTrainees).map(([key, id]) => [key, { id, email: `${id.toLowerCase()}@internet.test`, password: TRAINEE_PASSWORD }])
      ),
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

/*
| Plan B Task 6 (instructors): a term that is open (in 2093, so no student
| joins it and no other test file meets it), a section (block) of each AC
| program with the three trainees in them, a trainee with no section, and
| two instructor accounts:
|
|   INSTR  a pure instructor: only an instructor grant, on the BSIT section
|   BOTH   a coordinator of the BSIT program AND an instructor of the BSCS section
|
| Safe to call again: it puts back what a test may have changed (grants,
| sections, the trainees' blocks). A closed term holds a second BSIT section
| given to INSTR, which must never be in their scope.
*/
const INSTRUCTOR_PASSWORD = "BFxInstructor123!";

async function buildInstructorFixture() {
  const fx = await buildOrgFixture();
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  try {
    await db.query(`SELECT pg_advisory_lock(hashtext('B-FX instructor fixture'))`);
    const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
    const term = async (name, start, end, closed) =>
      (await one(`SELECT id FROM terms WHERE name = $1`, [name])) ??
      (await one(`INSERT INTO terms (name, start_date, end_date, is_closed) VALUES ($1, $2, $3, $4) RETURNING id`, [name, start, end, closed]));
    const open = await term(`${PREFIX}Instructor Term`, "2093-01-05", "2093-05-29", false);
    const closed = await term(`${PREFIX}Closed Term`, "2092-01-06", "2092-05-29", true);
    await db.query(`UPDATE terms SET is_closed = FALSE WHERE id = $1`, [open.id]);
    const block = async (programId, year, section, termId) =>
      (await one(`SELECT id FROM blocks WHERE program_id = $1 AND year_level = $2 AND section = $3 AND term_id = $4`, [programId, year, section, termId])) ??
      (await one(`INSERT INTO blocks (program_id, year_level, section, term_id) VALUES ($1, $2, $3, $4) RETURNING id`, [programId, year, section, termId]));
    const blocks = {
      it: (await block(fx.acBsitId, 4, "FXA", open.id)).id,
      cs: (await block(fx.acBscsId, 4, "FXB", open.id)).id,
      ab: (await block(fx.acAbId, 4, "FXC", open.id)).id,
      itClosed: (await block(fx.acBsitId, 3, "FXD", closed.id)).id,
    };
    // The three trainees sit in their own program's section; they stay in no term.
    for (const [student, key] of [[fx.trainees.it, "it"], [fx.trainees.cs, "cs"], [fx.trainees.ab, "ab"]]) {
      await db.query(`UPDATE students SET block_id = $2 WHERE student_id = $1`, [student, blocks[key]]);
    }
    // A BSIT trainee with no section: the Instructor home counts them, names none. (Not "B-FX-S-": lists read that.)
    const noSection = `${PREFIX}N-NOSECTION`;
    await db.query("BEGIN");
    await db.query(
      `INSERT INTO students (student_id, email, password, name, is_active, campus_id, program_id)
       VALUES ($1, $2, 'x', $3, TRUE, $4, $5) ON CONFLICT (student_id) DO NOTHING`,
      [noSection, `${noSection.toLowerCase()}@internet.test`, `${PREFIX}Trainee No Section`, fx.campuses.ac, fx.acBsitId]
    );
    await db.query(`UPDATE students SET term_id = NULL, block_id = NULL WHERE student_id = $1`, [noSection]);
    await db.query("COMMIT");

    const hash = await bcrypt.hash(INSTRUCTOR_PASSWORD, 4);
    const account = async (id) => {
      await db.query(
        `INSERT INTO coordinators (coordinator_id, email, password, name, department, is_active, must_change_password)
         VALUES ($1, $2, $3, $4, 'B-FX', TRUE, FALSE) ON CONFLICT (coordinator_id) DO UPDATE SET is_active = TRUE, password = $3`,
        [id, `${id.toLowerCase()}@internet.test`, hash, `${PREFIX}${id}`]
      );
      return { id, email: `${id.toLowerCase()}@internet.test`, password: INSTRUCTOR_PASSWORD };
    };
    const instr = await account(`${PREFIX}INSTR`);
    const both = await account(`${PREFIX}BOTH`);
    // Exactly these live grants of one role; the others are ended.
    const exactly = async (id, role, wanted) => {
      const key = (kind, scopeId) => `${kind}:${scopeId ?? 0}`;
      const keep = new Set(wanted.map(([kind, scopeId]) => key(kind, scopeId)));
      const live = (await db.query(
        `SELECT id, scope_kind, scope_id FROM role_grants WHERE account_kind = 'faculty' AND account_id = $1 AND role = $2 AND revoked_at IS NULL`,
        [id, role]
      )).rows;
      for (const row of live) {
        if (!keep.has(key(row.scope_kind, row.scope_id))) {
          await db.query(`UPDATE role_grants SET revoked_at = NOW(), revoked_by = 'B-FX fixture' WHERE id = $1`, [row.id]);
        }
      }
      for (const [kind, scopeId] of wanted) {
        if (live.some((row) => key(row.scope_kind, row.scope_id) === key(kind, scopeId))) continue;
        await db.query(
          `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
           VALUES ('faculty', $1, $2, $3, $4, 'B-FX fixture', 'test fixture')`,
          [id, role, kind, scopeId]
        );
      }
    };
    await exactly(instr.id, "coordinator", []);
    await exactly(instr.id, "instructor", [["section", blocks.it], ["section", blocks.itClosed]]);
    await exactly(both.id, "coordinator", [["program", fx.acBsitId]]);
    await exactly(both.id, "instructor", [["section", blocks.cs]]);
    // Sections taught: INSTR the open BSIT section (and a closed term's); BOTH the BSCS one.
    // Put back without a gap (other test files read these accounts at the same time): rows are added, none removed.
    for (const [id, block, termId, subject] of [
      [instr.id, blocks.it, open.id, "IT401"],
      [instr.id, blocks.itClosed, closed.id, "IT301"],
      [both.id, blocks.cs, open.id, "CS401"],
    ]) {
      await db.query(`INSERT INTO instructor_sections (account_id, block_id, term_id, subject_code, assigned_by) VALUES ($1, $2, $3, $4, 'B-FX fixture') ON CONFLICT DO NOTHING`, [id, block, termId, subject]);
    }
    return { ...fx, terms: { open: open.id, closed: closed.id }, blocks, noSection, instructors: { instr, both } };
  } finally {
    await db.end();
  }
}

module.exports = { buildOrgFixture, buildInstructorFixture, PREFIX, AC_COORDINATOR };
