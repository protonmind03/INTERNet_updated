import type express from "express";
import type { Pool } from "pg";
import { companyScopeSql, currentScope, supervisorScopeSql, traineeScopeSql } from "../auth/scope";
import { logger } from "../services/logger";

/*
|--------------------------------------------------------------------------
| THE SUBJECT INSTRUCTOR'S PORTAL: ITS OWN ROUTES (Plan B Task 6)
|--------------------------------------------------------------------------
|
| A faculty account acting as an instructor (token activeRole 'instructor').
| Everything here is read through the request's scope (auth/scope.ts): the
| trainees whose section (block) the instructor teaches in an open term,
| inside the instructor's grants. The middleware answers 404 for a trainee
| outside it before a handler runs, exactly as for one that does not exist.
|
| Trainees with no section are invisible to an instructor. Home shows only a
| COUNT of those in the instructor's programs, so the gap is visible and no
| name is.
|
*/

type Authed = express.Request & { auth?: { role: string; id: string } };

type Notification = {
  studentId?: string;
  title: string;
  message: string;
  type: string;
  link?: string;
  entity?: { type: string; id: string | number };
};

type Dependencies = {
  pool: Pool;
  requireInstructor: express.RequestHandler;
  createNotification: (notification: Notification) => Promise<void>;
};

/** "BSIT 4A": the program, year and section as people say it. */
const BLOCK_LABEL = `(p.short_code || ' ' || b.year_level::text || b.section)`;

export function registerInstructorRoutes(app: express.Express, deps: Dependencies): void {
  const { pool, requireInstructor, createNotification } = deps;

  const fail = (res: express.Response, err: unknown, words: string, message: string) => {
    logger.error({ err }, words);
    return res.status(500).json({ message });
  };

  /*
  | Home: the sections taught, how many trainees need a look, the weekly
  | reports waiting for this instructor, and how many trainees in the same
  | programs have no section (a count, never names).
  */
  app.get("/api/instructor/home", requireInstructor, async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      const scope = currentScope();
      const sections = scope.kind === "grants" ? scope.sections : [];
      const inScope = traineeScopeSql(scope, "s", 0);
      const taught = await pool.query(
        `SELECT isec.block_id, ${BLOCK_LABEL} AS label, p.name AS program, isec.subject_code, t.name AS term,
                (SELECT COUNT(*)::int FROM students s WHERE s.block_id = b.id AND s.is_active = TRUE AND ${inScope.sql}) AS trainees,
                (SELECT COUNT(*)::int FROM students s
                 JOIN student_projections sp ON sp.student_id = s.student_id
                 WHERE s.block_id = b.id AND s.is_active = TRUE AND sp.at_risk = TRUE AND ${inScope.sql}) AS needs_follow_up
         FROM instructor_sections isec
         JOIN terms t ON t.id = isec.term_id AND t.is_closed = FALSE
         JOIN blocks b ON b.id = isec.block_id AND b.term_id = isec.term_id
         JOIN programs p ON p.id = b.program_id
         WHERE isec.account_id = $${inScope.values.length + 1} AND isec.block_id = ANY($${inScope.values.length + 2}::int[])
         ORDER BY p.short_code, b.year_level, b.section, isec.subject_code NULLS FIRST`,
        [...inScope.values, auth.id, sections]
      );
      const counts = await pool.query<{ needs_follow_up: number; pending_review: number }>(
        `SELECT (SELECT COUNT(*)::int FROM students s
                 JOIN student_projections sp ON sp.student_id = s.student_id
                 WHERE s.is_active = TRUE AND sp.at_risk = TRUE AND ${inScope.sql}) AS needs_follow_up,
                (SELECT COUNT(*)::int FROM journals j JOIN students s ON s.student_id = j.student_id
                 WHERE s.is_active = TRUE AND j.instructor_reviewed_at IS NULL AND j.status <> 'Returned' AND ${inScope.sql}) AS pending_review`,
        inScope.values
      );
      // scope: a count only, of trainees in the instructor's programs with no section; no row or name leaves.
      const unplaced = await pool.query<{ without_section: number }>(
        `SELECT COUNT(*)::int AS without_section FROM students s
         WHERE s.is_active = TRUE AND s.block_id IS NULL
           AND s.program_id IN (SELECT program_id FROM blocks WHERE id = ANY($1::int[]))`,
        [sections]
      );
      return res.json({
        sections: taught.rows,
        needs_follow_up: counts.rows[0].needs_follow_up,
        pending_review: counts.rows[0].pending_review,
        without_section: unplaced.rows[0].without_section,
      });
    } catch (err) {
      return fail(res, err, "instructor home failed", "Failed to load your sections.");
    }
  });

  const TRAINEE_COLUMNS = `s.student_id, s.name, s.email, s.company, s.required_hours,
       pr.short_code AS program, ${BLOCK_LABEL.replace(/\bp\./g, "pr.")} AS section,
       COALESCE(sp.at_risk, FALSE) AS at_risk,
       COALESCE((SELECT SUM(a.hours) FROM attendance a WHERE a.student_id = s.student_id AND a.status = 'Verified'), 0)::float AS verified_hours`;
  const TRAINEE_FROM = `FROM students s
       LEFT JOIN programs pr ON pr.id = s.program_id
       LEFT JOIN blocks b ON b.id = s.block_id
       LEFT JOIN student_projections sp ON sp.student_id = s.student_id`;

  app.get("/api/instructor/trainees", requireInstructor, async (_req, res) => {
    try {
      const inScope = traineeScopeSql(currentScope(), "s", 0);
      const found = await pool.query(
        `SELECT ${TRAINEE_COLUMNS} ${TRAINEE_FROM}
         WHERE s.is_active = TRUE AND ${inScope.sql}
         ORDER BY pr.short_code, b.year_level, b.section, s.name LIMIT 500`,
        inScope.values
      );
      return res.json({ trainees: found.rows });
    } catch (err) {
      return fail(res, err, "instructor trainees failed", "Failed to load your trainees.");
    }
  });

  app.get("/api/instructor/trainees/:studentId", requireInstructor, async (req, res) => {
    try {
      const inScope = traineeScopeSql(currentScope(), "s", 1);
      const found = await pool.query(
        `SELECT ${TRAINEE_COLUMNS} ${TRAINEE_FROM}
         WHERE TRIM(s.student_id::text) = TRIM($1) AND ${inScope.sql}`,
        [req.params.studentId, ...inScope.values]
      );
      if (found.rows.length === 0) return res.status(404).json({ message: "Student not found." });
      return res.json({ trainee: found.rows[0] });
    } catch (err) {
      return fail(res, err, "instructor trainee failed", "Failed to load the trainee.");
    }
  });

  app.get("/api/instructor/trainees/:studentId/attendance", requireInstructor, async (req, res) => {
    try {
      const inScope = traineeScopeSql(currentScope(), "s", 1);
      const found = await pool.query(
        `SELECT a.id, a.date::text AS date, a.time_in, a.time_out, a.hours::float AS hours, a.status
         FROM attendance a JOIN students s ON s.student_id = a.student_id
         WHERE TRIM(s.student_id::text) = TRIM($1) AND ${inScope.sql}
         ORDER BY a.date DESC LIMIT 120`,
        [req.params.studentId, ...inScope.values]
      );
      return res.json({ attendance: found.rows });
    } catch (err) {
      return fail(res, err, "instructor attendance failed", "Failed to load the attendance.");
    }
  });

  app.get("/api/instructor/trainees/:studentId/journals", requireInstructor, async (req, res) => {
    try {
      const inScope = traineeScopeSql(currentScope(), "s", 1);
      const found = await pool.query(
        `SELECT j.id, j.week_start::text AS week_start, j.status, j.activities, j.learnings, j.challenges, j.solutions,
                j.review_notes, j.instructor_notes, j.instructor_reviewed_at
         FROM journals j JOIN students s ON s.student_id = j.student_id
         WHERE TRIM(s.student_id::text) = TRIM($1) AND ${inScope.sql}
         ORDER BY j.week_start DESC LIMIT 60`,
        [req.params.studentId, ...inScope.values]
      );
      return res.json({ journals: found.rows });
    } catch (err) {
      return fail(res, err, "instructor journals failed", "Failed to load the weekly reports.");
    }
  });

  app.get("/api/instructor/trainees/:studentId/evaluation", requireInstructor, async (req, res) => {
    try {
      const inScope = traineeScopeSql(currentScope(), "s", 1);
      const found = await pool.query(
        `SELECT e.supervisor_name, e.ratings, e.average::float AS average, e.remarks, e.submitted_at
         FROM final_evaluations e JOIN students s ON s.student_id = e.student_id
         WHERE TRIM(s.student_id::text) = TRIM($1) AND ${inScope.sql}`,
        [req.params.studentId, ...inScope.values]
      );
      return res.json({ evaluation: found.rows[0] ?? null });
    } catch (err) {
      return fail(res, err, "instructor evaluation failed", "Failed to load the evaluation.");
    }
  });

  app.get("/api/instructor/trainees/:studentId/deployment", requireInstructor, async (req, res) => {
    try {
      const inScope = traineeScopeSql(currentScope(), "s", 1);
      const found = await pool.query(
        `SELECT s.company, c.id AS company_id, c.address, sup.supervisor_id, sup.name AS supervisor, sup.email AS supervisor_email,
                s.cleared_for_deployment_at
         FROM students s
         LEFT JOIN companies c ON c.id = s.company_id
         LEFT JOIN supervisors sup ON TRIM(sup.supervisor_id::text) = TRIM(s.supervisor_id::text)
         WHERE TRIM(s.student_id::text) = TRIM($1) AND ${inScope.sql}`,
        [req.params.studentId, ...inScope.values]
      );
      if (found.rows.length === 0) return res.status(404).json({ message: "Student not found." });
      return res.json({ deployment: found.rows[0] });
    } catch (err) {
      return fail(res, err, "instructor deployment failed", "Failed to load the placement.");
    }
  });

  app.get("/api/instructor/companies", requireInstructor, async (_req, res) => {
    try {
      const scope = currentScope();
      const companies = companyScopeSql(scope, "c", 0);
      const trainees = traineeScopeSql(scope, "s", companies.values.length);
      const found = await pool.query(
        `SELECT c.id, c.name, c.address,
                (SELECT COUNT(*)::int FROM students s WHERE s.company_id = c.id AND s.is_active = TRUE AND ${trainees.sql}) AS trainees
         FROM companies c WHERE ${companies.sql} ORDER BY c.name LIMIT 200`,
        [...companies.values, ...trainees.values]
      );
      return res.json({ companies: found.rows });
    } catch (err) {
      return fail(res, err, "instructor companies failed", "Failed to load the companies.");
    }
  });

  app.get("/api/instructor/supervisors", requireInstructor, async (_req, res) => {
    try {
      const scope = currentScope();
      const supervisors = supervisorScopeSql(scope, "sup", 0);
      const trainees = traineeScopeSql(scope, "s", supervisors.values.length);
      const found = await pool.query(
        `SELECT sup.supervisor_id, sup.name, sup.email, sup.company,
                (SELECT COUNT(*)::int FROM students s
                 WHERE TRIM(s.supervisor_id::text) = TRIM(sup.supervisor_id::text) AND s.is_active = TRUE AND ${trainees.sql}) AS trainees
         FROM supervisors sup WHERE ${supervisors.sql} ORDER BY sup.name LIMIT 200`,
        [...supervisors.values, ...trainees.values]
      );
      return res.json({ supervisors: found.rows });
    } catch (err) {
      return fail(res, err, "instructor supervisors failed", "Failed to load the supervisors.");
    }
  });

  /*
  | An instructor's review of a weekly report: a note, kept apart from the
  | supervisor's. Missing and outside the sections answer alike (404, before
  | this runs: auth/scope.ts SCOPED_RECORDS).
  */
  app.patch("/api/instructor/journals/:id/review", requireInstructor, async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      const notes = typeof req.body?.notes === "string" ? req.body.notes.trim() : "";
      if (notes.length > 1000) return res.status(400).json({ message: "Keep the note to 1000 characters." });
      const inScope = traineeScopeSql(currentScope(), "s", 3);
      const updated = await pool.query(
        `UPDATE journals j
         SET instructor_reviewed_by = $2, instructor_reviewed_at = NOW(), instructor_notes = $3::text
         FROM students s
         WHERE j.id = $1 AND s.student_id = j.student_id AND ${inScope.sql}
         RETURNING j.id, j.student_id, j.week_start::text AS week_start, j.status, j.instructor_notes, j.instructor_reviewed_at`,
        [Number(req.params.id), auth.id, notes || null, ...inScope.values]
      );
      if (updated.rows.length === 0) return res.status(404).json({ message: "Weekly report not found." });
      await pool.query(
        `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
         VALUES ('coordinator', $1, 'journal.instructor_review', 'journal', $2, $3)`,
        [auth.id, String(updated.rows[0].id), JSON.stringify({ acting_as: "instructor", student_id: updated.rows[0].student_id })]
      );
      return res.json({ journal: updated.rows[0] });
    } catch (err) {
      return fail(res, err, "instructor journal review failed", "Failed to save your review.");
    }
  });

  /*
  | A message to the trainees of the instructor's sections (or one of them):
  | a notification to each, nobody outside the scope.
  */
  app.post("/api/instructor/announcements", requireInstructor, async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
      const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
      if (title.length < 3 || title.length > 120) {
        return res.status(400).json({ message: "Give the announcement a title (3 to 120 characters)." });
      }
      if (message.length < 5 || message.length > 2000) {
        return res.status(400).json({ message: "Write the announcement (5 to 2000 characters)." });
      }
      const blockId = req.body?.block_id === undefined || req.body?.block_id === null ? null : Number(req.body.block_id);
      if (blockId !== null && !Number.isSafeInteger(blockId)) {
        return res.status(400).json({ message: "Choose one of your sections." });
      }
      const inScope = traineeScopeSql(currentScope(), "s", 1);
      const audience = await pool.query<{ student_id: string }>(
        `SELECT s.student_id FROM students s
         WHERE s.is_active = TRUE AND ($1::int IS NULL OR s.block_id = $1::int) AND ${inScope.sql}`,
        [blockId, ...inScope.values]
      );
      if (audience.rows.length === 0) {
        return res.status(409).json({ message: "There is nobody active in that group to send it to." });
      }
      for (const row of audience.rows) {
        try {
          await createNotification({ studentId: String(row.student_id), title: `Announcement: ${title}`, message, type: "announcement" });
        } catch (err) {
          logger.error({ err }, "instructor announcement delivery failed");
        }
      }
      await pool.query(
        `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
         VALUES ('coordinator', $1, 'announcement.send', 'announcement', NULL, $2)`,
        [auth.id, JSON.stringify({ acting_as: "instructor", block_id: blockId, recipients: audience.rows.length, title })]
      );
      return res.status(201).json({
        message: `Announcement sent to ${audience.rows.length} ${audience.rows.length === 1 ? "person" : "people"}.`,
        recipients: audience.rows.length,
      });
    } catch (err) {
      return fail(res, err, "instructor announcement failed", "Failed to send the announcement.");
    }
  });
}
