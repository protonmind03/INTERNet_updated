import type express from "express";
import type { Pool } from "pg";
import { setGrants } from "../auth/grants";
import { companyScopeSql, currentScope, traineeScopeSql } from "../auth/scope";
import { latestScreeningPassed } from "./htes";

/*
|--------------------------------------------------------------------------
| THE OJT DIRECTOR'S PORTAL: ITS OWN ROUTES (Phase 1.6)
|--------------------------------------------------------------------------
|
| Director only. The Director also reads and changes what the office
| shares with the coordinators (the programs, the OJT rules, coordinator
| accounts), through those routes (requireStaff and requireOffice in
| server.ts); what is here exists for the Director alone:
|
|   the campus at a glance, by college
|   which colleges or programs each coordinator looks after (their scope)
|   the agencies, with what approving one needs
|
*/

type Authed = express.Request & { auth?: { role: string; id: string } };
type Dependencies = { pool: Pool; requireDirector: express.RequestHandler };

const ids = (value: unknown): number[] | null => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 100) return null;
  if (value.some((item) => !Number.isSafeInteger(item) || (item as number) < 1)) return null;
  return [...new Set(value as number[])].sort((a, b) => a - b);
};

export function registerDirectorRoutes(app: express.Express, deps: Dependencies): void {
  const { pool, requireDirector } = deps;

  /*
  | The campus at a glance: for each college, its active interns, how many
  | are cleared for deployment, on track, at risk (the projection says they
  | finish after the term, student_projections), and the agreements of
  | their companies ending within 30 days. Plus the same for the campus.
  */
  app.get("/api/director/overview", requireDirector, async (_req, res) => {
    try {
      // Plan B Task 10: through the Director's grants (a system grant: everyone; none: nothing).
      const scope = currentScope();
      const interns = traineeScopeSql(scope, "s", 0);
      const companies = companyScopeSql(scope, "co", interns.values.length);
      const rows = (
        await pool.query<{
          college_id: number | null;
          college: string | null;
          short_name: string | null;
          mark_key: string | null;
          interns: number;
          cleared: number;
          at_risk: number;
          agreements_ending: number;
        }>(
          `WITH interns AS (
             SELECT s.student_id, s.company_id, s.cleared_for_deployment_at, p.college_id,
                    COALESCE(sp.at_risk, FALSE) AS at_risk
             FROM students s
             LEFT JOIN programs p ON p.id = s.program_id
             LEFT JOIN student_projections sp ON sp.student_id = s.student_id
             WHERE s.is_active = TRUE AND ${interns.sql}
           )
           SELECT c.id AS college_id, c.name AS college, c.short_name, c.mark_key,
                  COUNT(i.student_id)::int AS interns,
                  COUNT(i.student_id) FILTER (WHERE i.cleared_for_deployment_at IS NOT NULL)::int AS cleared,
                  COUNT(i.student_id) FILTER (WHERE i.at_risk)::int AS at_risk,
                  (SELECT COUNT(DISTINCT co.id)::int FROM companies co
                   WHERE co.moa_expiry BETWEEN CURRENT_DATE AND CURRENT_DATE + 30
                     AND co.id IN (SELECT company_id FROM interns WHERE college_id = c.id)) AS agreements_ending
           FROM colleges c
           LEFT JOIN interns i ON i.college_id = c.id
           WHERE c.is_active = TRUE
           GROUP BY c.id
           UNION ALL
           -- Students with no program are in no college: shown on their own line when there are any.
           SELECT NULL, NULL, NULL, NULL,
                  COUNT(*)::int,
                  COUNT(*) FILTER (WHERE cleared_for_deployment_at IS NOT NULL)::int,
                  COUNT(*) FILTER (WHERE at_risk)::int,
                  0
           FROM interns WHERE college_id IS NULL
           HAVING COUNT(*) > 0
           ORDER BY 2 NULLS LAST`,
          interns.values
        )
      ).rows;
      const campus = await pool.query<{ interns: number; cleared: number; at_risk: number; agreements_ending: number }>(
        `SELECT
           (SELECT COUNT(*)::int FROM students s WHERE s.is_active AND ${interns.sql}) AS interns,
           (SELECT COUNT(*)::int FROM students s WHERE s.is_active AND s.cleared_for_deployment_at IS NOT NULL AND ${interns.sql}) AS cleared,
           (SELECT COUNT(*)::int FROM students s JOIN student_projections sp ON sp.student_id = s.student_id
             WHERE s.is_active AND sp.at_risk AND ${interns.sql}) AS at_risk,
           (SELECT COUNT(*)::int FROM companies co
             WHERE co.is_active AND co.moa_expiry BETWEEN CURRENT_DATE AND CURRENT_DATE + 30 AND ${companies.sql}) AS agreements_ending`,
        [...interns.values, ...companies.values]
      );
      const colleges = rows.map((row) => ({ ...row, on_track: row.interns - row.at_risk }));
      const total = campus.rows[0];
      return res.json({ campus: { ...total, on_track: total.interns - total.at_risk }, colleges });
    } catch (error) {
      console.error("DIRECTOR OVERVIEW ERROR:", error);
      return res.status(500).json({ message: "Failed to load the campus overview." });
    }
  });

  // Every coordinator with the colleges and programs they look after, and
  // the campuses a whole-campus grant gives them (Plan B Task 2). With none
  // of these they see no student.
  app.get("/api/director/coordinators", requireDirector, async (_req, res) => {
    try {
      const result = await pool.query(
        `SELECT c.coordinator_id, c.name, c.email, c.is_active,
                COALESCE(ARRAY_AGG(cs.college_id) FILTER (WHERE cs.college_id IS NOT NULL), '{}') AS college_ids,
                COALESCE(ARRAY_AGG(cs.program_id) FILTER (WHERE cs.program_id IS NOT NULL), '{}') AS program_ids,
                COALESCE((
                  SELECT ARRAY_AGG(campus.code ORDER BY campus.code)
                  FROM role_grants g JOIN campuses campus ON campus.id = g.scope_id
                  WHERE g.account_kind = 'faculty' AND g.account_id = c.coordinator_id AND g.role = 'coordinator'
                    AND g.scope_kind = 'campus' AND g.revoked_at IS NULL
                ), '{}') AS campus_codes
         FROM coordinators c
         LEFT JOIN coordinator_scopes cs ON cs.coordinator_id = c.coordinator_id
         GROUP BY c.coordinator_id, c.name, c.email, c.is_active
         ORDER BY c.is_active DESC, c.name`
      );
      return res.json({ coordinators: result.rows });
    } catch (error) {
      console.error("DIRECTOR COORDINATORS ERROR:", error);
      return res.status(500).json({ message: "Failed to load the coordinators." });
    }
  });

  /*
  | The agencies the Director approves or suspends (Phase 1.3): each
  | company's kind, status and the version it was read at (the change goes
  | through PUT /api/coordinator/company-records/:id/hte-status), its MOA,
  | its slots against its active students, its latest screening (approving
  | a private one needs it to have passed), and the colleges it serves (its
  | programs, or its students' programs; with no program list it takes any,
  | takes_any_program) for the college marks. Waiting ones first.
  */
  app.get("/api/director/htes", requireDirector, async (_req, res) => {
    try {
      // Plan B Task 10: the agencies inside the Director's grants (a system grant: all; none: nothing).
      const inScope = companyScopeSql(currentScope(), "c", 0);
      const result = await pool.query(
        `SELECT c.id, c.name, c.address, c.hte_type, c.status, c.version, c.is_active, c.slots,
                c.moa_notarized, TO_CHAR(c.moa_expiry, 'YYYY-MM-DD') AS moa_expiry,
                (c.moa_document_name IS NOT NULL) AS moa_on_file,
                (SELECT COUNT(*)::int FROM students s WHERE s.company_id = c.id AND s.is_active = TRUE) AS active_students,
                ${latestScreeningPassed("c.id")} AS screening_passed,
                NOT EXISTS (SELECT 1 FROM company_programs cp WHERE cp.company_id = c.id) AS takes_any_program,
                (SELECT JSON_BUILD_OBJECT('screened_on', TO_CHAR(cs.screened_on, 'YYYY-MM-DD'), 'decision', cs.decision, 'notes', cs.notes)
                   FROM company_screenings cs WHERE cs.company_id = c.id
                   ORDER BY cs.screened_on DESC, cs.id DESC LIMIT 1) AS last_screening,
                COALESCE((SELECT ARRAY_AGG(DISTINCT p.college_id) FROM programs p
                   WHERE p.college_id IS NOT NULL
                     AND (p.id IN (SELECT program_id FROM company_programs WHERE company_id = c.id)
                          OR p.id IN (SELECT program_id FROM students WHERE company_id = c.id AND is_active = TRUE))), '{}') AS college_ids
         FROM companies c
         WHERE ${inScope.sql}
         ORDER BY c.is_active DESC,
                  CASE c.status WHEN 'screening' THEN 0 WHEN 'applied' THEN 1 WHEN 'suspended' THEN 2 ELSE 3 END,
                  LOWER(c.name)`,
        inScope.values
      );
      return res.json({ companies: result.rows });
    } catch (error) {
      console.error("DIRECTOR HTES ERROR:", error);
      return res.status(500).json({ message: "Failed to load the agencies." });
    }
  });

  // Replaces a coordinator's scope: colleges, programs, and whole campuses
  // (campus_codes, optional). Nothing chosen: no grant, so no student.
  app.put("/api/director/coordinators/:coordinatorId/scopes", requireDirector, async (req, res) => {
    const colleges = ids(req.body?.college_ids);
    const programs = ids(req.body?.program_ids);
    if (!colleges || !programs) return res.status(400).json({ message: "Choose colleges and programs from the lists." });
    const codesGiven: unknown = req.body?.campus_codes ?? [];
    if (!Array.isArray(codesGiven) || codesGiven.length > 20 || codesGiven.some((code) => typeof code !== "string" || !/^[A-Za-z]{2,4}$/.test(code))) {
      return res.status(400).json({ message: "Choose campuses from the list." });
    }
    const campusCodes = [...new Set((codesGiven as string[]).map((code) => code.toUpperCase()))];
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const coordinator = await client.query(`SELECT name FROM coordinators WHERE coordinator_id = $1 FOR UPDATE`, [
        req.params.coordinatorId,
      ]);
      if (coordinator.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ message: "Coordinator not found." });
      }
      const known = await client.query<{ colleges: number; programs: number }>(
        `SELECT (SELECT COUNT(*)::int FROM colleges WHERE id = ANY($1::int[])) AS colleges,
                (SELECT COUNT(*)::int FROM programs WHERE id = ANY($2::int[])) AS programs`,
        [colleges, programs]
      );
      if (known.rows[0].colleges !== colleges.length || known.rows[0].programs !== programs.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({ message: "One of those colleges or programs does not exist." });
      }
      const campuses = await client.query<{ id: number; is_active: boolean }>(`SELECT id, is_active FROM campuses WHERE code = ANY($1::text[])`, [campusCodes]);
      if (campuses.rows.length !== campusCodes.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({ message: "One of those campuses does not exist." });
      }
      // A campus not yet onboarded is given to nobody (Plan B Task 2).
      if (campuses.rows.some((campus) => !campus.is_active)) {
        await client.query("ROLLBACK");
        return res.status(400).json({ message: "That campus is not onboarded yet, so nobody can be given it." });
      }
      const before = await client.query<{ college_id: number | null; program_id: number | null }>(
        `DELETE FROM coordinator_scopes WHERE coordinator_id = $1 RETURNING college_id, program_id`,
        [req.params.coordinatorId]
      );
      for (const college of colleges) {
        await client.query(`INSERT INTO coordinator_scopes (coordinator_id, college_id) VALUES ($1, $2)`, [req.params.coordinatorId, college]);
      }
      for (const program of programs) {
        await client.query(`INSERT INTO coordinator_scopes (coordinator_id, program_id) VALUES ($1, $2)`, [req.params.coordinatorId, program]);
      }
      // Plan B Task 2: what the coordinator may see is their role grants
      // (auth/grants.ts), replaced here to match, by this Director. None
      // chosen leaves no grant: the coordinator sees no student.
      await setGrants(
        client,
        { kind: "faculty", id: String(req.params.coordinatorId) },
        "coordinator",
        [
          ...campuses.rows.map((campus) => ({ scopeKind: "campus" as const, scopeId: Number(campus.id) })),
          ...colleges.map((college) => ({ scopeKind: "college" as const, scopeId: college })),
          ...programs.map((program) => ({ scopeKind: "program" as const, scopeId: program })),
        ],
        { role: "director", id: String((req as Authed).auth?.id) },
        "Set on the Director's scope page"
      );
      await client.query("COMMIT");
      const name = coordinator.rows[0].name;
      const none = colleges.length + programs.length + campusCodes.length === 0;
      return res.json({
        message: none
          ? `${name} now has no colleges or programs, so sees no student until some are given.`
          : `${name}'s colleges and programs saved.`,
        // For the audit log: the old and the new value.
        old: {
          college_ids: before.rows.flatMap((row) => (row.college_id ? [row.college_id] : [])),
          program_ids: before.rows.flatMap((row) => (row.program_id ? [row.program_id] : [])),
        },
        value: { college_ids: colleges, program_ids: programs },
        by: (req as Authed).auth?.id,
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      console.error("SAVE COORDINATOR SCOPES ERROR:", error);
      return res.status(500).json({ message: "Failed to save the coordinator's colleges and programs." });
    } finally {
      client.release();
    }
  });
}
