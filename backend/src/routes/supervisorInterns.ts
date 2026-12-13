/*
| A supervisor's own interns, and the complaints a supervisor files.
|
| G-4: cut out of server.ts unchanged. server.ts calls registerSupervisorInternRoutes at
| the same point in its route order as before.
*/
import type { Express } from "express";
import type { ServerDeps, AuthedRequest } from "../server";
import { sameId, sqlSameId } from "../services/ids";
import { deletePrivateFile, savePrivateFile } from "../services/privateFileStore";
import { released } from "../services/taskRelease";
import { uploadQuota } from "../services/uploadQuota";

export function registerSupervisorInternRoutes(app: Express, deps: Pick<ServerDeps, "notifyCoordinators" | "pool" | "requireRole" | "upload">): void {
  const { notifyCoordinators, pool, requireRole, upload } = deps;

  /*
  |--------------------------------------------------------------------------
  | SUPERVISOR'S OWN INTERNS (list + quick stats)
  |--------------------------------------------------------------------------
  |
  | The supervisor dashboard already linked to "/supervisor/interns" but the
  | page — and this endpoint — never existed.
  |
  */

  app.get(
    "/api/supervisor/:supervisorId/interns",
    requireRole("supervisor"),
    async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const { supervisorId } = req.params;
      if (!auth || !sameId(auth.id, supervisorId)) {
        return res.status(403).json({ message: "You can only view your own interns." });
      }

      const result = await pool.query(
        `
      SELECT
        s.student_id, s.name, s.email, s.program, s.company, s.required_hours,
        s.phone, s.emergency_contact_name, s.emergency_contact_phone,
        -- Where the intern is placed, when linked: for the supervisor's
        -- "Program and block" choice.
        (SELECT p.short_code FROM programs p WHERE p.id = s.program_id) AS program_code,
        -- PSU redesign (migration 071): the organisation mark beside the program line.
        (SELECT m.name FROM majors m WHERE m.id = s.major_id) AS major,
        (SELECT COALESCE(m.mark_key, p.mark_key) FROM programs p LEFT JOIN majors m ON m.id = s.major_id
          WHERE p.id = s.program_id) AS org_mark_key,
        (SELECT CASE WHEN m.mark_key IS NOT NULL THEN m.org_name ELSE p.org_name END
           FROM programs p LEFT JOIN majors m ON m.id = s.major_id WHERE p.id = s.program_id) AS org_name,
        (SELECT bp.short_code || ' ' || b.year_level || UPPER(TRIM(b.section))
           FROM blocks b JOIN programs bp ON bp.id = b.program_id
          WHERE b.id = s.block_id) AS block_name,
        -- Plan B Task 10 fix round 1: the intern's open deployment, for the
        -- supervisor's home: its status, and its department (none while it
        -- is the company's "Unassigned").
        placed.status AS deployment_status,
        placed.department,
        (
          SELECT COALESCE(SUM(a.hours), 0) FROM attendance a
          WHERE ${sqlSameId("a.student_id", "s.student_id")}
            AND a.status = 'Verified'
        ) AS hours_rendered,
        (
          SELECT COUNT(*) FROM tasks t
          WHERE ${sqlSameId("t.student_id", "s.student_id")}
            AND t.status IN ('Pending', 'In Progress')
            AND ${released("t.")}
        ) AS active_tasks,
        (
          SELECT COUNT(*) FROM tasks t
          WHERE ${sqlSameId("t.student_id", "s.student_id")}
            AND t.status = 'Submitted'
        ) AS tasks_awaiting_review
      FROM students s
      LEFT JOIN LATERAL (
        SELECT d.status, CASE WHEN dep.is_unassigned THEN NULL ELSE dep.name END AS department
        FROM deployments d JOIN departments dep ON dep.id = d.department_id
        WHERE d.student_id = s.student_id AND d.end_date IS NULL
        ORDER BY d.id DESC LIMIT 1
      ) placed ON TRUE
      WHERE ${sqlSameId("s.supervisor_id", "$1")}
      AND s.is_active = TRUE
      ORDER BY s.name ASC
      `,
        [supervisorId]
      );

      const interns = result.rows.map((row) => ({
        ...row,
        hours_rendered: Number(row.hours_rendered),
        active_tasks: Number(row.active_tasks),
        tasks_awaiting_review: Number(row.tasks_awaiting_review),
        completion: row.required_hours
          ? Math.min(
              100,
              Math.round(
                (Number(row.hours_rendered) / Number(row.required_hours)) * 100
              )
            )
          : 0,
      }));

      return res.json({ interns });
    } catch (error) {
      console.error("GET SUPERVISOR INTERNS ERROR:", error);
      return res.status(500).json({
        message: "Failed to load interns.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | SUPERVISOR COMPLAINT FILING & TRACKING
  |--------------------------------------------------------------------------
  |
  | The original /api/complaints (student-facing) always wrote student_id as
  | the filer, so a supervisor had no way to file one themselves even though
  | the design doc lists Supervisor as one of the actors for this feature.
  | filed_by_supervisor_id is nullable so the original student flow is
  | untouched.
  |
  */

  app.post(
    "/api/complaints/supervisor",
    requireRole("supervisor"),
    upload.single("evidence"),
    uploadQuota(pool, "evidence"),
    async (req, res) => {
    let uploadedFileName: string | undefined;
    let complaintSaved = false;
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        reported_student_name,
        category,
        description,
      } = req.body;

      if (!auth || auth.role !== "supervisor") {
        return res.status(401).json({ message: "Supervisor login is required." });
      }
      if (!category || !description) {
        return res.status(400).json({
          message: "category and description are required.",
        });
      }

      // When the report names one of the supervisor's interns, keep the link
      // to that student so the coordinator knows exactly who it is about.
      let reportedStudentId: string | null = null;
      let reportedStudentName: string | null = reported_student_name || null;
      const requestedStudentId =
        typeof req.body?.reported_student_id === "string" ? req.body.reported_student_id.trim() : "";
      if (requestedStudentId) {
        const intern = await pool.query<{ student_id: string; name: string }>(
          `SELECT student_id, name FROM students WHERE student_id = $1 AND supervisor_id = $2`,
          [requestedStudentId, auth.id]
        );
        if (intern.rows.length === 0) {
          return res.status(403).json({
            message: "You can only report a concern about one of your own interns.",
          });
        }
        reportedStudentId = intern.rows[0].student_id;
        reportedStudentName = intern.rows[0].name;
      }

      // "File Complaint" includes "Attach Evidence/File" for every actor.
      let evidenceUrl: string | null = null;
      if (req.file) {
        uploadedFileName = await savePrivateFile(req.file);
        evidenceUrl = `/uploads/${uploadedFileName}`;
      }

      const result = await pool.query(
        `
      INSERT INTO complaints
        (filed_by_supervisor_id, report_type, reported_student_name, category, description, evidence_url, status,
         reported_student_id)
      VALUES ($1, 'student', $2, $3, $4, $5, 'Pending', $6)
      RETURNING *
      `,
        [
          auth.id,
          reportedStudentName,
          String(category).trim(),
          String(description).trim(),
          evidenceUrl,
          reportedStudentId,
        ]
      );
      complaintSaved = true;
      // The coordinators who see it on their Concerns page: those whose grant covers
      // the intern it is about; with no intern named, those who see the supervisor
      // (Plan B final review I1: before, a system grant only).
      await notifyCoordinators(reportedStudentId ? { studentId: reportedStudentId } : { supervisorId: String(auth.id) }, {
        title: "New concern filed",
        message: `A supervisor reported a ${String(category).trim()} concern for coordinator review.`,
        type: "warning",
      });

      return res.status(201).json({
        message: "Concern sent.",
        complaint: result.rows[0],
      });
    } catch (error) {
      if (uploadedFileName && !complaintSaved) {
        await deletePrivateFile(uploadedFileName).catch((cleanupError) => {
          console.error("FAILED TO REMOVE UNSAVED COMPLAINT EVIDENCE:", cleanupError);
        });
      }
      console.error("FILE SUPERVISOR COMPLAINT ERROR:", error);
      return res.status(500).json({
        message: "Failed to send the concern.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    }
  );

  app.get(
    "/api/complaints/supervisor/:supervisorId",
    requireRole("supervisor"),
    async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const { supervisorId } = req.params;
      if (!auth || !sameId(auth.id, supervisorId)) {
        return res.status(403).json({
          message: "You can only view your own concerns.",
        });
      }

      const result = await pool.query(
        `
      SELECT * FROM complaints
      WHERE filed_by_supervisor_id = $1
      ORDER BY created_at DESC
      `,
        [supervisorId]
      );

      return res.json({ complaints: result.rows });
    } catch (error) {
      console.error("GET SUPERVISOR COMPLAINTS ERROR:", error);
      return res.status(500).json({
        message: "Failed to load concerns.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    }
  );
}
