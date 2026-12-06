import type express from "express";
import type { Pool, PoolClient } from "pg";
import { grantRole, revokeGrant, type GrantActor } from "../auth/grants";
import { blockInScope, blockScopeSql, currentScope } from "../auth/scope";
import { logger } from "../services/logger";
import { StaffIdError, campusOf, lockStaffIds, nextStaffId } from "../services/staffIds";

/*
|--------------------------------------------------------------------------
| INSTRUCTOR ACCOUNTS: MADE BY COORDINATORS, SEEN AND REVOKED BY THE DIRECTOR
| (Plan B Task 6, design B §11, D-22)
|--------------------------------------------------------------------------
|
| A pure instructor is a row of coordinators holding only 'instructor'
| grants: one per section (a block) they were given, so the grant never
| reaches past what the coordinator who made it holds (Task 2 N1). Which
| sections they teach, for which term and subject, is instructor_sections.
|
|   GET  /api/coordinator/instructors/choices      the sections a coordinator may give
|   GET  /api/coordinator/instructors              the instructors with a section inside the coordinator's scope (paged)
|   POST /api/coordinator/instructors              make one, with sections
|   PUT  /api/coordinator/instructors/:id/sections replace their sections inside the coordinator's scope
|   GET  /api/director/grants                      every live grant (the Director sees all)
|   DELETE /api/director/grants/:id                revoke any grant
|
| A coordinator names only blocks inside their own scope; any other block, or
| one that does not exist, is 404 (the same words), and nothing is written.
| The admin does not assign roles. The starting password is the coordinator's
| to give, as for every account they make (it must be changed at first
| sign-in); the account mail moves to the queue with Plan D.
|
*/

type Authed = express.Request & { auth?: { role: string; id: string; activeRole?: string } };

type Dependencies = {
  pool: Pool;
  requireCoordinator: express.RequestHandler;
  requireDirector: express.RequestHandler;
  hashPassword: (plain: string) => Promise<string>;
  passwordPolicyError: (password: unknown) => string | null;
};

type Section = { blockId: number; termId: number; subjectCode: string | null };

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

/** The sections a request names, or the reason it cannot be read. */
function readSections(value: unknown): Section[] | string {
  if (!Array.isArray(value)) return "Send the sections as a list.";
  if (value.length > 60) return "Give at most 60 sections at a time.";
  const seen = new Set<string>();
  const sections: Section[] = [];
  for (const item of value) {
    const blockId = Number(item?.block_id);
    const termId = Number(item?.term_id);
    if (!Number.isSafeInteger(blockId) || blockId < 1 || !Number.isSafeInteger(termId) || termId < 1) {
      return "Each section needs a block and a term.";
    }
    const subject = text(item?.subject_code);
    if (subject.length > 20) return "Keep a subject code to 20 characters.";
    const key = `${blockId}:${termId}:${subject.toUpperCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sections.push({ blockId, termId, subjectCode: subject || null });
  }
  return sections;
}

export function registerInstructorAccountRoutes(app: express.Express, deps: Dependencies): void {
  const { pool, requireCoordinator, requireDirector, hashPassword, passwordPolicyError } = deps;

  /** Every block named is inside the coordinator's scope and every term open: else a Refusal, before anything is written. */
  async function checkSections(sections: Section[]): Promise<void> {
    const scope = currentScope();
    for (const section of sections) {
      if (!(await blockInScope(pool, scope, section.blockId))) throw new Refusal(404, "Block not found.");
      // The block belongs to the term it is given for: a section of a closed term is not taught in an open one.
      const sameTerm = await pool.query(`SELECT 1 FROM blocks WHERE id = $1 AND term_id = $2`, [section.blockId, section.termId]);
      if (sameTerm.rows.length === 0) throw new Refusal(400, "That section does not belong to that term.");
    }
    const terms = await pool.query<{ id: number }>(`SELECT id FROM terms WHERE id = ANY($1::int[]) AND is_closed = FALSE`, [
      [...new Set(sections.map((section) => section.termId))],
    ]);
    if (terms.rows.length !== new Set(sections.map((section) => section.termId)).size) {
      throw new Refusal(404, "Term not found, or it is closed.");
    }
  }

  /** Writes the sections taught and the section grants that cover them, inside the caller's transaction. */
  async function writeSections(client: PoolClient, accountId: string, sections: Section[], actor: GrantActor): Promise<void> {
    for (const section of sections) {
      const live = await client.query(
        `SELECT 1 FROM role_grants WHERE account_kind = 'faculty' AND account_id = $1 AND role = 'instructor'
           AND scope_kind = 'section' AND scope_id = $2 AND revoked_at IS NULL`,
        [accountId, section.blockId]
      );
      if (live.rows.length === 0) {
        // Access to a section that was withdrawn is given back only by the Director.
        const withdrawn = await client.query(
          `SELECT 1 FROM role_grants WHERE account_kind = 'faculty' AND account_id = $1 AND role = 'instructor'
             AND scope_kind = 'section' AND scope_id = $2 AND revoked_at IS NOT NULL AND revoked_by <> $3`,
          [accountId, section.blockId, actor.id]
        );
        if (withdrawn.rows.length > 0) {
          throw new Refusal(409, "Access to one of those sections was withdrawn. Ask the OJT Director.");
        }
        await grantRole(client, { kind: "faculty", id: accountId }, "instructor", { scopeKind: "section", scopeId: section.blockId }, actor, "A section they teach");
      }
      await client.query(
        `INSERT INTO instructor_sections (account_id, block_id, term_id, subject_code, assigned_by)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
        [accountId, section.blockId, section.termId, section.subjectCode, actor.id]
      );
    }
  }

  const SECTIONS_SQL = `
    SELECT isec.block_id, isec.term_id, t.name AS term, isec.subject_code,
           (p.short_code || ' ' || b.year_level::text || b.section) AS label
    FROM instructor_sections isec
    JOIN blocks b ON b.id = isec.block_id
    JOIN programs p ON p.id = b.program_id
    JOIN terms t ON t.id = isec.term_id
    WHERE isec.account_id = $1
    ORDER BY t.start_date DESC, p.short_code, b.year_level, b.section, isec.subject_code NULLS FIRST`;

  /** The sections this coordinator may give: blocks of an open term inside their scope. */
  app.get("/api/coordinator/instructors/choices", requireCoordinator, async (_req, res) => {
    try {
      const inScope = blockScopeSql(currentScope(), "b", 0);
      const found = await pool.query(
        `SELECT b.id AS block_id, (p.short_code || ' ' || b.year_level::text || b.section) AS label, p.name AS program,
                t.id AS term_id, t.name AS term
         FROM blocks b JOIN programs p ON p.id = b.program_id JOIN terms t ON t.id = b.term_id AND t.is_closed = FALSE
         WHERE ${inScope.sql}
         ORDER BY t.start_date DESC, p.short_code, b.year_level, b.section LIMIT 500`,
        inScope.values
      );
      return res.json({ sections: found.rows });
    } catch (err) {
      logger.error({ err }, "listing the sections to give failed");
      return res.status(500).json({ message: "Failed to load the sections." });
    }
  });

  /*
  | The instructors with a section inside the coordinator's scope (only those
  | sections are shown), or that they made and gave no section yet. A page at
  | a time (at most 100, as /api/director/grants), in two queries whatever
  | the number of instructors or sections (Plan B final review I3).
  */
  app.get("/api/coordinator/instructors", requireCoordinator, async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
      const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
      if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(offset) || offset < 0) {
        return res.status(400).json({ message: "Ask for a page with a whole limit of 1 or more and an offset of 0 or more." });
      }
      const pageSize = Math.min(limit, 100);
      const inScope = blockScopeSql(currentScope(), "b", 0);
      const me = inScope.values.length + 1;
      const visible = `
        WITH mine AS (
          SELECT isec.account_id, isec.block_id, isec.term_id, t.name AS term, isec.subject_code,
                 (p.short_code || ' ' || b.year_level::text || b.section) AS label,
                 t.start_date, p.short_code, b.year_level, b.section
          FROM instructor_sections isec
          JOIN blocks b ON b.id = isec.block_id
          JOIN programs p ON p.id = b.program_id
          JOIN terms t ON t.id = isec.term_id
          WHERE ${inScope.sql}
        ),
        visible AS (
          SELECT c.coordinator_id, c.name, c.email, c.is_active
          FROM coordinators c
          WHERE EXISTS (SELECT 1 FROM role_grants g WHERE g.account_kind = 'faculty' AND g.account_id = c.coordinator_id
                          AND g.role = 'instructor' AND g.revoked_at IS NULL)
            AND (EXISTS (SELECT 1 FROM mine m WHERE m.account_id = c.coordinator_id)
                 OR (NOT EXISTS (SELECT 1 FROM instructor_sections x WHERE x.account_id = c.coordinator_id)
                     AND EXISTS (SELECT 1 FROM role_grants made WHERE made.account_id = c.coordinator_id
                                   AND made.role = 'instructor' AND made.granted_by = $${me})))
        )`;
      const page = await pool.query(
        `${visible}
         SELECT v.coordinator_id, v.name, v.email, v.is_active,
                COALESCE((SELECT json_agg(json_build_object('block_id', m.block_id, 'term_id', m.term_id, 'term', m.term,
                                                            'subject_code', m.subject_code, 'label', m.label)
                                  ORDER BY m.start_date DESC, m.short_code, m.year_level, m.section, m.subject_code NULLS FIRST)
                          FROM mine m WHERE m.account_id = v.coordinator_id), '[]'::json) AS sections
         FROM visible v
         ORDER BY v.name, v.coordinator_id
         LIMIT $${me + 1} OFFSET $${me + 2}`,
        [...inScope.values, auth.id, pageSize, offset]
      );
      const total = await pool.query<{ total: number }>(`${visible} SELECT COUNT(*)::int AS total FROM visible`, [...inScope.values, auth.id]);
      return res.json({ instructors: page.rows, total: total.rows[0].total, limit: pageSize, offset });
    } catch (err) {
      logger.error({ err }, "listing instructors failed");
      return res.status(500).json({ message: "Failed to load the instructors." });
    }
  });

  app.post("/api/coordinator/instructors", requireCoordinator, async (req, res) => {
    const client = await pool.connect();
    try {
      const auth = (req as Authed).auth!;
      const name = text(req.body?.name);
      const email = text(req.body?.email).toLowerCase();
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      if (name.length < 2 || name.length > 150) return res.status(400).json({ message: "Enter the instructor's name." });
      if (!EMAIL_PATTERN.test(email) || email.length > 150) return res.status(400).json({ message: "Enter a valid email address." });
      const policy = passwordPolicyError(password);
      if (policy) return res.status(400).json({ message: `Starting password: ${policy}` });
      const sections = readSections(req.body?.sections);
      if (typeof sections === "string") return res.status(400).json({ message: sections });
      if (sections.length === 0) return res.status(400).json({ message: "Give the instructor at least one section." });
      await checkSections(sections);

      // The ID takes the campus of the first section (services/staffIds.ts); the coordinators' block of numbers.
      const campusRow = await pool.query<{ code: string }>(
        `SELECT c.code FROM blocks b JOIN programs p ON p.id = b.program_id JOIN campuses c ON c.id = p.campus_id WHERE b.id = $1`,
        [sections[0].blockId]
      );
      const campus = campusOf(campusRow.rows[0]?.code);
      if (!campus) return res.status(404).json({ message: "Block not found." });
      if ((await pool.query(`SELECT 1 FROM coordinators WHERE LOWER(email) = $1`, [email])).rows.length > 0) {
        return res.status(409).json({ message: "An account with that email already exists." });
      }
      const hashed = await hashPassword(password);
      const actor: GrantActor = { role: "coordinator", id: auth.id };
      await client.query("BEGIN");
      await lockStaffIds(client, "coordinator");
      const id = await nextStaffId(client, "coordinator", campus);
      const made = await client.query(
        `INSERT INTO coordinators (coordinator_id, email, password, name, department, is_active, must_change_password)
         VALUES ($1, $2, $3, $4, 'Subject Instructor', TRUE, TRUE)
         RETURNING coordinator_id, name, email, is_active`,
        [id, email, hashed, name]
      );
      await writeSections(client, id, sections, actor);
      await client.query(
        `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
         VALUES ('coordinator', $1, 'instructor.create', 'account', $2, $3)`,
        [auth.id, id, JSON.stringify({ sections: sections.length })]
      );
      await client.query("COMMIT");
      return res.status(201).json({
        message: `Instructor account ${id} created. They must set their own password at first sign-in.`,
        instructor: { ...made.rows[0], sections: (await pool.query(SECTIONS_SQL, [id])).rows },
      });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (err instanceof Refusal) return res.status(err.status).json({ message: err.message });
      if (err instanceof StaffIdError) return res.status(409).json({ message: err.message });
      if ((err as { code?: string }).code === "23505") return res.status(409).json({ message: "An account with that email already exists." });
      logger.error({ err }, "creating an instructor failed");
      return res.status(500).json({ message: "Failed to create the instructor account." });
    } finally {
      client.release();
    }
  });

  app.put("/api/coordinator/instructors/:id/sections", requireCoordinator, async (req, res) => {
    const client = await pool.connect();
    try {
      const auth = (req as Authed).auth!;
      const accountId = String(req.params.id);
      const sections = readSections(req.body?.sections);
      if (typeof sections === "string") return res.status(400).json({ message: sections });
      const scope = currentScope();
      // The account must be an instructor this coordinator may manage: it holds an instructor grant, and
      // either it was theirs to make or it teaches something inside their scope.
      const held = await pool.query(
        `SELECT 1 FROM role_grants WHERE account_kind = 'faculty' AND account_id = $1 AND role = 'instructor' AND revoked_at IS NULL`,
        [accountId]
      );
      if (held.rows.length === 0) return res.status(404).json({ message: "Instructor not found." });
      const current = (await pool.query<{ block_id: number }>(`SELECT block_id FROM instructor_sections WHERE account_id = $1`, [accountId])).rows;
      let manageable = (await pool.query(`SELECT 1 FROM role_grants WHERE account_id = $1 AND role = 'instructor' AND granted_by = $2`, [accountId, auth.id])).rows.length > 0;
      for (const row of current) manageable = manageable || (await blockInScope(pool, scope, Number(row.block_id)));
      if (!manageable) return res.status(404).json({ message: "Instructor not found." });
      await checkSections(sections);

      const actor: GrantActor = { role: "coordinator", id: auth.id };
      await client.query("BEGIN");
      // Replace what is inside this coordinator's scope; sections another coordinator gave are left alone.
      const mine: number[] = [];
      for (const row of current) if (await blockInScope(pool, scope, Number(row.block_id))) mine.push(Number(row.block_id));
      await client.query(`DELETE FROM instructor_sections WHERE account_id = $1 AND block_id = ANY($2::int[])`, [accountId, mine]);
      await writeSections(client, accountId, sections, actor);
      await client.query(
        `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
         VALUES ('coordinator', $1, 'instructor.sections', 'account', $2, $3)`,
        [auth.id, accountId, JSON.stringify({ sections: sections.length })]
      );
      await client.query("COMMIT");
      return res.json({ message: "Sections saved.", sections: (await pool.query(SECTIONS_SQL, [accountId])).rows });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (err instanceof Refusal) return res.status(err.status).json({ message: err.message });
      logger.error({ err }, "saving an instructor's sections failed");
      return res.status(500).json({ message: "Failed to save the sections." });
    } finally {
      client.release();
    }
  });

  /*
  | The Director: every live grant, and revoking any. The request after a
  | revoke is refused (the scope is read fresh), for an Instructor with no
  | grant left, outright (server.ts enterScope).
  */
  /*
  | Plan B Task 10: a page at a time (limit 1-100, default 100; offset), with
  | the total. The Director's home asks for the faculty grants (account=
  | faculty: what coordinators gave), newest first (order=recent), to keep or
  | revoke; without order the list is by role and name, as before.
  */
  app.get("/api/director/grants", requireDirector, async (req, res) => {
    try {
      const role = text(req.query.role);
      const account = text(req.query.account);
      const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
      const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
      if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(offset) || offset < 0) {
        return res.status(400).json({ message: "Ask for a page with a whole limit of 1 or more and an offset of 0 or more." });
      }
      if (account !== "" && !["faculty", "director", "admin"].includes(account)) {
        return res.status(400).json({ message: "That is not a kind of account." });
      }
      const pageSize = Math.min(limit, 100);
      const order = text(req.query.order) === "recent" ? "g.granted_at DESC, g.id DESC" : "g.role, account_name, g.id";
      const found = await pool.query(
        `SELECT g.id, g.account_kind, g.account_id, g.role, g.scope_kind, g.scope_id, g.granted_by, g.granted_at,
                COALESCE(c.name, d.name, a.name) AS account_name,
                COALESCE(gc.name, gd.name, g.granted_by) AS granted_by_name,
                CASE g.scope_kind
                  WHEN 'campus' THEN (SELECT name FROM campuses WHERE id = g.scope_id)
                  WHEN 'college' THEN (SELECT name FROM colleges WHERE id = g.scope_id)
                  WHEN 'program' THEN (SELECT name FROM programs WHERE id = g.scope_id)
                  WHEN 'section' THEN (SELECT p.short_code || ' ' || b.year_level::text || b.section FROM blocks b JOIN programs p ON p.id = b.program_id WHERE b.id = g.scope_id)
                  ELSE 'Whole system' END AS scope_name
         FROM role_grants g
         LEFT JOIN coordinators c ON g.account_kind = 'faculty' AND c.coordinator_id = g.account_id
         LEFT JOIN directors d ON g.account_kind = 'director' AND d.director_id = g.account_id
         LEFT JOIN system_admins a ON g.account_kind = 'admin' AND a.admin_id = g.account_id
         LEFT JOIN coordinators gc ON gc.coordinator_id = g.granted_by
         LEFT JOIN directors gd ON gd.director_id = g.granted_by
         WHERE g.revoked_at IS NULL AND ($1 = '' OR g.role = $1) AND ($2 = '' OR g.account_kind = $2)
         ORDER BY ${order} LIMIT $3 OFFSET $4`,
        [role, account, pageSize, offset]
      );
      const total = await pool.query<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM role_grants g
         WHERE g.revoked_at IS NULL AND ($1 = '' OR g.role = $1) AND ($2 = '' OR g.account_kind = $2)`,
        [role, account]
      );
      return res.json({ grants: found.rows, total: total.rows[0].total, limit: pageSize, offset });
    } catch (err) {
      logger.error({ err }, "listing grants failed");
      return res.status(500).json({ message: "Failed to load the grants." });
    }
  });

  app.delete("/api/director/grants/:id", requireDirector, async (req, res) => {
    const client = await pool.connect();
    try {
      const auth = (req as Authed).auth!;
      const id = String(req.params.id);
      if (!/^\d{1,15}$/.test(id)) return res.status(404).json({ message: "Grant not found." });
      await client.query("BEGIN");
      const grant = await client.query<{ account_kind: string; account_id: string }>(
        `SELECT account_kind, account_id FROM role_grants WHERE id = $1 AND revoked_at IS NULL FOR UPDATE`,
        [Number(id)]
      );
      if (grant.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ message: "Grant not found." });
      }
      // Never one's own: a Director who removed their own access could not put it back.
      if (grant.rows[0].account_kind === "director" && grant.rows[0].account_id === auth.id) {
        await client.query("ROLLBACK");
        return res.status(409).json({ message: "You cannot revoke your own access." });
      }
      const revoked = await revokeGrant(client, Number(id), { role: "director", id: auth.id });
      await client.query("COMMIT");
      return res.json({ message: "Grant revoked.", revoked });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      logger.error({ err }, "revoking a grant failed");
      return res.status(500).json({ message: "Failed to revoke the grant." });
    } finally {
      client.release();
    }
  });
}
