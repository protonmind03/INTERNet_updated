/*
| The OJT schedule as students and supervisors read it.
|
| G-4: cut out of server.ts unchanged. server.ts calls registerScheduleViewRoutes at
| the same point in its route order as before.
*/
import type { Express } from "express";
import type { ServerDeps, AuthedRequest } from "../server";
import { sameId } from "../services/ids";

export function registerScheduleViewRoutes(app: Express, deps: Pick<ServerDeps, "pool" | "requireRole" | "schedulePatternOf">): void {
  const { pool, requireRole, schedulePatternOf } = deps;

  /*
  |--------------------------------------------------------------------------
  | OJT SCHEDULE
  |--------------------------------------------------------------------------
  */

  app.get(
    "/api/ojt-schedule/:studentId",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const {
          studentId,
        } = req.params;

        if (!auth || !sameId(auth.id, studentId)) {
          return res.status(403).json({
            message: "You can only view your own OJT schedule.",
          });
        }

        if (!studentId) {
          return res.status(400).json({
            message:
              "Student ID is required.",
          });
        }

        const result =
          await pool.query(
            `
          SELECT
            id,
            student_id,
            COALESCE(week, 1)::int AS week,
            day,
            start_time,
            end_time,
            TO_CHAR(lunch_start, 'HH24:MI') AS lunch_start,
            TO_CHAR(lunch_end, 'HH24:MI') AS lunch_end,
            focus,
            hours,
            is_active

          FROM ojt_schedule

          WHERE student_id = $1
          AND is_active = TRUE

          ORDER BY
            COALESCE(week, 1),
            CASE day
              WHEN 'Monday' THEN 1
              WHEN 'Tuesday' THEN 2
              WHEN 'Wednesday' THEN 3
              WHEN 'Thursday' THEN 4
              WHEN 'Friday' THEN 5
              WHEN 'Saturday' THEN 6
              WHEN 'Sunday' THEN 7
              ELSE 8
            END
          `,
            [studentId]
          );

        return res.json({
          schedule:
            result.rows,
          // One week, or two taking turns from the anchor Monday (Iteration 11).
          pattern: await schedulePatternOf(String(studentId)),
        });
      } catch (error) {
        console.error(
          "GET OJT SCHEDULE ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to get OJT schedule.",
          error:
            error instanceof Error
              ? error.message
              : String(error),
        });
      }
    }
  );

  app.get(
    "/api/company/:studentId",
    requireRole("student"),
    async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const { studentId } = req.params;
      if (!auth || !sameId(auth.id, studentId)) {
        return res.status(403).json({
          message: "You can only view your own company information.",
        });
      }
      const result = await pool.query(
        `
      SELECT
        COALESCE(c.name, s.company, '') AS name,
        COALESCE(sup.name, '') AS supervisor,
        COALESCE(
          CASE WHEN dep.is_unassigned THEN NULL ELSE dep.name END,
          supervisor_department_name(sup),
          ''
        ) AS department,
        COALESCE(
          NULLIF(TRIM(br.address), ''),
          NULLIF(TRIM(c.address), ''),
          NULLIF(TRIM(CONCAT_WS(', ', NULLIF(TRIM(br.municipality), ''), NULLIF(TRIM(br.province), ''))), ''),
          NULLIF(TRIM(CONCAT_WS(', ', NULLIF(TRIM(c.municipality), ''), NULLIF(TRIM(c.province), ''))), ''),
          ''
        ) AS address,
        COALESCE(c.contact_person, '') AS contact_person,
        COALESCE(c.contact_phone, '') AS contact_phone,
        COALESCE(c.contact_email, '') AS contact_email,
        TO_CHAR(d.start_date, 'YYYY-MM-DD') AS start_date,
        TO_CHAR(d.end_date, 'YYYY-MM-DD') AS end_date,
        COALESCE(d.role_task, '') AS role_task
      FROM students s
      LEFT JOIN deployments d
        ON d.student_id::text = s.student_id::text AND d.end_date IS NULL
      LEFT JOIN companies c
        ON c.id = COALESCE(d.company_id, s.company_id)
      LEFT JOIN branches br
        ON br.id = d.branch_id
      LEFT JOIN departments dep
        ON dep.id = d.department_id
      LEFT JOIN supervisors sup
        ON sup.supervisor_id::text = COALESCE(d.supervisor_id, s.supervisor_id)::text
      WHERE s.student_id::text = $1::text
      LIMIT 1
      `,
        [studentId]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Student not found." });
      }

      return res.json({ company: result.rows[0] });
    } catch (error) {
      console.error("GET STUDENT COMPANY ERROR:", error);
      return res.status(500).json({
        message: "Failed to load company information.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    }
  );
}
