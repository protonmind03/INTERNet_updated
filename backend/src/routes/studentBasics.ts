/*
| A student's own details, tasks and attendance.
|
| G-4: cut out of server.ts unchanged. server.ts calls registerStudentBasicsRoutes at
| the same point in its route order as before.
*/
import type { Express } from "express";
import type { ServerDeps, AuthedRequest } from "../server";
import { registerTimeRecordRoutes } from "./timeRecord";
import { DAY_RULE_COLUMNS, MAX_SHIFT_HOURS } from "../services/attendanceColumns";
import { autoCountOnSql } from "../services/autoCount";
import { loadDayPlan, planForApp } from "../services/dayRules";
import { sameId } from "../services/ids";
import { phToday } from "../services/phTime";
import { deletePrivateFile, readPrivateFile, savePrivateFile } from "../services/privateFileStore";
import { released } from "../services/taskRelease";

export function registerStudentBasicsRoutes(app: Express, deps: Pick<ServerDeps, "pool" | "requireRole">): void {
  const { pool, requireRole } = deps;

  /*
  |--------------------------------------------------------------------------
  | GET STUDENT INFORMATION
  |--------------------------------------------------------------------------
  */

  // Iteration 20. Registered here, before GET /api/student/:studentId, which
  // would otherwise take /api/student/signature for a student id.
  registerTimeRecordRoutes(app, { pool, requireRole, savePrivateFile, deletePrivateFile, readPrivateFile });

  app.get(
    "/api/student/:studentId",
    requireRole(["student", "supervisor", "coordinator"]),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const {
          studentId,
        } = req.params;

        if (!studentId) {
          return res.status(400).json({
            message:
              "Student ID is required.",
          });
        }
        if (auth?.role === "student" && !sameId(auth.id, studentId)) {
          return res.status(403).json({
            message: "You can only view your own student information.",
          });
        }
        if (auth?.role === "supervisor") {
          const assignment = await pool.query(
            `SELECT 1 FROM students WHERE student_id = $1 AND supervisor_id = $2 AND is_active = TRUE`,
            [studentId, auth.id]
          );
          if (assignment.rows.length === 0) {
            return res.status(403).json({
              message: "You can only view your assigned interns.",
            });
          }
        }

        const result =
          await pool.query(
            `
          SELECT
            id,
            student_id,
            email,
            name,
            program,
            company
          FROM students
          WHERE student_id = $1
          `,
            [studentId]
          );

        if (result.rows.length === 0) {
          return res.status(404).json({
            message:
              "Student not found.",
          });
        }

        return res.json({
          student:
            result.rows[0],
        });
      } catch (error) {
        console.error(
          "GET STUDENT ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to get student information.",
          error:
            error instanceof Error
              ? error.message
              : String(error),
        });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | GET TASKS FOR STUDENT
  |--------------------------------------------------------------------------
  */

  app.get(
    "/api/tasks/student/:studentId",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const {
          studentId,
        } = req.params;

        if (!auth || !sameId(auth.id, studentId)) {
          return res.status(403).json({ message: "You can only view your own tasks." });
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
            title,
            status,
            description,
            assigned_by,
            assigned_by_id,
            priority,
            due_date,
            submission_notes,
            submission_file,
            submitted_at,
            review_notes,
            review_rating,
            reviewed_at,
            created_at,
            attachment_file,
            attachment_name,
            group_task_id,
            (SELECT g.name FROM task_groups g WHERE g.id = tasks.task_group_id) AS team_name
          FROM tasks
          WHERE student_id = $1
            AND ${released()}
          ORDER BY due_date ASC
          `,
            [studentId]
          );

        return res.json(result.rows);
      } catch (error) {
        console.error(
          "GET TASKS ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to get tasks.",
          error:
            error instanceof Error
              ? error.message
              : String(error),
        });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | GET STUDENT ATTENDANCE
  |--------------------------------------------------------------------------
  */

  app.get(
    "/api/attendance/:studentId",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const {
          studentId,
        } = req.params;

        if (!auth || !sameId(auth.id, studentId)) {
          return res.status(403).json({
            message: "You can only view your own attendance.",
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
            TO_CHAR(
              date,
              'YYYY-MM-DD'
            ) AS date,
            time_in,
            break_time,
            break_end_time,
            time_out,
            hours,
            note,
            status,
            image_url,
            review_notes,
            verified_by,
            verified_at,
            correction_note,
            corrected_at,
            capture_method,
            recorded_offline,
            (offline_time_in_request IS NOT NULL) AS offline_time_in,
            (SELECT COUNT(*)::int FROM attachments px WHERE px.owner_type = 'attendance' AND px.owner_id = attendance.id AND px.removed_at IS NULL) AS pictures,
            accomplishments,
            time_corrected_at,
            time_correction_reason,
            rejection_scope,
            photo_rejection_reason,
            photo_rejected_at,
            photo_redo_status,
            photo_redo_due_at,
            ${DAY_RULE_COLUMNS},
            -- The latest appeal on this log, if any.
            -- 2026-10-27: a clean pending day counts on its own after this day (services/autoCount.ts).
            ${autoCountOnSql("attendance", "(SELECT st.liveness_strict FROM students st WHERE st.student_id = attendance.student_id)", MAX_SHIFT_HOURS)} AS auto_count_on,
            auto_counted,
            (SELECT JSON_BUILD_OBJECT('id', p.id, 'kind', p.kind, 'status', p.status, 'decision_note', p.decision_note)
               FROM attendance_appeals p WHERE p.attendance_id = attendance.id
              ORDER BY p.created_at DESC, p.id DESC LIMIT 1) AS appeal,
            -- The tasks the student said they worked on that day.
            (SELECT COALESCE(JSON_AGG(JSON_BUILD_OBJECT('id', wt.id, 'title', wt.title) ORDER BY wt.id), '[]'::json)
               FROM attendance_tasks wx JOIN tasks wt ON wt.id = wx.task_id
              WHERE wx.attendance_id = attendance.id) AS tasks
          FROM attendance
          WHERE student_id = $1
          ORDER BY
            date DESC,
            id DESC
          `,
            [studentId]
          );

        // Today's rules, so the app shows when the time-in opens and when the
        // day becomes afternoon-only without working either out itself.
        const today = planForApp(await loadDayPlan(pool, String(studentId), phToday()));

        return res.json({
          attendance:
            result.rows,
          today,
        });
      } catch (error) {
        console.error(
          "GET ATTENDANCE ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to get attendance records.",
          error:
            error instanceof Error
              ? error.message
              : String(error),
        });
      }
    }
  );
}
