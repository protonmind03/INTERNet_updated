/*
| The student dashboard, and a student's complaints.
|
| G-4: cut out of server.ts unchanged. server.ts calls registerStudentHomeRoutes at
| the same point in its route order as before.
*/
import type { Express } from "express";
import type { ServerDeps, AuthedRequest } from "../server";
import { sameId } from "../services/ids";
import { deletePrivateFile, savePrivateFile } from "../services/privateFileStore";
import { released } from "../services/taskRelease";
import { uploadQuota } from "../services/uploadQuota";

export function registerStudentHomeRoutes(app: Express, deps: Pick<ServerDeps, "notifyCoordinators" | "pool" | "requireRole" | "upload">): void {
  const { notifyCoordinators, pool, requireRole, upload } = deps;

  /*
  |--------------------------------------------------------------------------
  | STUDENT DASHBOARD
  |--------------------------------------------------------------------------
  */

  app.get(
    "/api/dashboard/:studentId",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const {
          studentId,
        } = req.params;

        if (!auth || !sameId(auth.id, studentId)) {
          return res.status(403).json({
            message: "You can only view your own dashboard.",
          });
        }

        if (!studentId) {
          return res.status(400).json({
            message:
              "Student ID is required.",
          });
        }

        /*
        |--------------------------------------------------------------------------
        | ATTENDANCE TOTALS
        |--------------------------------------------------------------------------
        */

        const attendanceResult =
          await pool.query(
            `
          SELECT
            COALESCE(
              SUM(hours),
              0
            ) AS hours_rendered,

            COUNT(*) AS days_logged

          FROM attendance

          WHERE student_id = $1
          AND status = 'Verified'
          `,
            [studentId]
          );

        /*
        |--------------------------------------------------------------------------
        | TASK TOTALS
        |--------------------------------------------------------------------------
        */

        const taskResult =
          await pool.query(
            `
          SELECT
            COUNT(*) FILTER (
              WHERE status IN (
                'Pending',
                'In Progress'
              )
            ) AS active_tasks,

            COUNT(*) AS total_tasks,

            COUNT(*) FILTER (
              WHERE status = 'Reviewed'
            ) AS completed_tasks

          FROM tasks

          WHERE student_id = $1
            AND ${released()}
          `,
            [studentId]
          );

        /*
        |--------------------------------------------------------------------------
        | WEEKLY HOURS
        |--------------------------------------------------------------------------
        */

        const weeklyResult =
          await pool.query(
            `
          SELECT
            TO_CHAR(
              date,
              'Dy'
            ) AS day,

            COALESCE(
              SUM(hours),
              0
            ) AS hours

          FROM attendance

          WHERE student_id = $1

          AND status = 'Verified'

          AND date >= CURRENT_DATE
            - INTERVAL '6 days'

          GROUP BY date

          ORDER BY date ASC
          `,
            [studentId]
          );

        /*
        |--------------------------------------------------------------------------
        | CONVERT VALUES
        |--------------------------------------------------------------------------
        */

        const hoursRendered =
          Number(
            attendanceResult
              .rows[0]
              .hours_rendered
          );

        const daysLogged =
          Number(
            attendanceResult
              .rows[0]
              .days_logged
          );

        const activeTasks =
          Number(
            taskResult
              .rows[0]
              .active_tasks
          );

        const totalTasks =
          Number(
            taskResult
              .rows[0]
              .total_tasks
          );

        const completedTasks =
          Number(
            taskResult
              .rows[0]
              .completed_tasks
          );

        /*
        |--------------------------------------------------------------------------
        | REQUIRED HOURS
        |--------------------------------------------------------------------------
        */

        const requiredHoursResult =
          await pool.query(
            `
          SELECT required_hours, completed_at
          FROM students
          WHERE student_id = $1
          `,
            [studentId]
          );

        const requiredHours =
          requiredHoursResult.rows.length > 0 &&
          requiredHoursResult.rows[0].required_hours
            ? Number(requiredHoursResult.rows[0].required_hours)
            : 180;

        const completion =
          requiredHours > 0
            ? Math.min(
                Math.round(
                  (
                    hoursRendered /
                    requiredHours
                  ) * 100
                ),
                100
              )
            : 0;

        return res.json({
          hoursRendered,
          requiredHours,
          daysLogged,
          activeTasks,
          completion,

          weeklyHours:
            weeklyResult.rows.map(
              (item) => ({
                day:
                  item.day,

                hours:
                  Number(
                    item.hours
                  ),
              })
            ),

          totalTasks,
          completedTasks,
          completedAt: requiredHoursResult.rows[0]?.completed_at ?? null,
        });
      } catch (error) {
        console.error(
          "DASHBOARD ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to get dashboard data.",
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
  | SUBMIT COMPLAINT
  |--------------------------------------------------------------------------
  */

  // scope: a student files their own (student_id = their id); only coordinators whose grant covers them are told (coordinatorCoversStudentSql, homes.test.cjs).
  app.post(
    "/api/complaints",
    requireRole("student"),
    upload.single("evidence"),
    uploadQuota(pool, "evidence"),
    async (req, res) => {
      let uploadedFileName: string | undefined;
      let complaintSaved = false;
      try {
        const auth = (req as AuthedRequest).auth;
        const {
          report_type,
          reported_student_name,
          reported_program_section,
          supervisor_name,
          company_name,
          category,
          description,
        } = req.body;

        if (!report_type) {
          return res.status(400).json({
            message:
              "Report type is required.",
          });
        }

        if (
          report_type !== "student" &&
          report_type !== "supervisor"
        ) {
          return res.status(400).json({
            message:
              "Invalid report type.",
          });
        }

        if (!category) {
          return res.status(400).json({
            message:
              "A category is required for the concern.",
          });
        }

        if (
          !description ||
          description.trim() === ""
        ) {
          return res.status(400).json({
            message:
              "A description is required for the concern.",
          });
        }
        if (!auth || auth.role !== "student") {
          return res.status(401).json({ message: "Student login is required." });
        }

        let evidenceUrl:
          | string
          | null = null;

        if (req.file) {
          uploadedFileName = await savePrivateFile(req.file);
          evidenceUrl = `/uploads/${uploadedFileName}`;
        }

        const cleanStudentName =
          typeof reported_student_name ===
            "string" &&
          reported_student_name.trim() !== ""
            ? reported_student_name.trim()
            : null;

        const cleanProgramSection =
          typeof reported_program_section ===
            "string" &&
          reported_program_section.trim() !== ""
            ? reported_program_section.trim()
            : null;

        const cleanSupervisorName =
          typeof supervisor_name ===
            "string" &&
          supervisor_name.trim() !== ""
            ? supervisor_name.trim()
            : null;

        const cleanCompanyName =
          typeof company_name ===
            "string" &&
          company_name.trim() !== ""
            ? company_name.trim()
            : null;

        const result =
          await pool.query(
            `
          INSERT INTO complaints
          (
            student_id,
            report_type,
            reported_student_name,
            reported_program_section,
            supervisor_name,
            company_name,
            category,
            description,
            evidence_url,
            status
          )

          VALUES
          (
            $1,
            $2,
            $3,
            $4,
            $5,
            $6,
            $7,
            $8,
            $9,
            'Pending'
          )

          RETURNING
            id,
            student_id,
            report_type,
            reported_student_name,
            reported_program_section,
            supervisor_name,
            company_name,
            category,
            description,
            evidence_url,
            status,
            resolved_by,
            resolution_notes,
            resolved_at,
            created_at,
            updated_at
          `,
            [
              auth.id,
              report_type,
              cleanStudentName,
              cleanProgramSection,
              cleanSupervisorName,
              cleanCompanyName,
              category.trim(),
              description.trim(),
              evidenceUrl,
            ]
          );
        complaintSaved = true;

        // Plan B Task 10: only the coordinators whose grant covers this trainee (not every campus's).
        await notifyCoordinators({ studentId: String(auth.id) }, {
          title: "New concern filed",
          message: `A student reported a ${category.trim()} concern for coordinator review.`,
          type: "warning",
        });

        return res.status(201).json({
          message:
            "Concern sent.",

          complaint:
            result.rows[0],
        });
      } catch (error) {
        if (uploadedFileName && !complaintSaved) {
          await deletePrivateFile(uploadedFileName).catch((cleanupError) => {
            console.error("FAILED TO REMOVE UNRECORDED COMPLAINT EVIDENCE:", cleanupError);
          });
        }
        console.error(
          "SUBMIT COMPLAINT ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to send the concern.",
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
  | GET COMPLAINTS FOR STUDENT
  |--------------------------------------------------------------------------
  */

  app.get(
    "/api/complaints/student/:studentId",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const {
          studentId,
        } = req.params;

        if (!auth || !sameId(auth.id, studentId)) {
          return res.status(403).json({
            message: "You can only view your own concerns.",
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
            report_type,
            reported_student_name,
            reported_program_section,
            supervisor_name,
            company_name,
            category,
            description,
            evidence_url,
            status,
            resolved_by,
            resolution_notes,
            resolved_at,
            created_at,
            updated_at,
            -- Coordinator replies since the student last opened the
            -- conversation: the count on the Resolution Center icon.
            (
              SELECT COUNT(*)::int FROM complaint_messages m
              WHERE m.complaint_id = complaints.id
                AND m.author_role = 'coordinator'
                AND m.created_at > COALESCE(complaints.filer_seen_at, '-infinity'::timestamp)
            ) AS new_replies
          FROM complaints
          WHERE student_id = $1
          ORDER BY created_at DESC
          `,
            [studentId]
          );

        return res.json({
          complaints:
            result.rows,
        });
      } catch (error) {
        console.error(
          "GET COMPLAINTS ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to load concerns.",
          error:
            error instanceof Error
              ? error.message
              : String(error),
        });
      }
    }
  );
}
