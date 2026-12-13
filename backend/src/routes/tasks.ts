/*
| Tasks: a supervisor assigns and reviews, a student submits.
|
| G-4: cut out of server.ts unchanged. server.ts calls registerTaskRoutes at
| the same point in its route order as before.
*/
import type { Express } from "express";
import type { ServerDeps, AuthedRequest } from "../server";
import { sameId, sqlSameId } from "../services/ids";
import { markActed } from "../services/notificationKinds";
import { phToday } from "../services/phTime";
import { deletePrivateFile, savePrivateFile } from "../services/privateFileStore";
import { readReleaseDay, released, scheduledLater } from "../services/taskRelease";
import { uploadQuota } from "../services/uploadQuota";
import { staleDecision } from "../services/versions";

export function registerTaskRoutes(app: Express, deps: Pick<ServerDeps, "createNotification" | "pool" | "requireRole" | "upload">): void {
  const { createNotification, pool, requireRole, upload } = deps;

  /*
  |--------------------------------------------------------------------------
  | TASK ASSIGNMENT (Supervisor assigns a task to their intern)
  |--------------------------------------------------------------------------
  */

  app.post("/api/tasks", requireRole("supervisor"), upload.single("attachment"), uploadQuota(pool, "task_file"), async (req, res) => {
    let attachmentFileName: string | undefined;
    let taskSaved = false;
    try {
      const auth = (req as AuthedRequest).auth;
      if (!auth || auth.role !== "supervisor") {
        return res.status(401).json({ message: "Supervisor login is required." });
      }
      const {
        student_id,
        title,
        description,
        priority,
        due_date,
        available_from,
      } = req.body;

      if (!student_id || !title || !due_date) {
        return res.status(400).json({
          message: "student_id, title, and due_date are required.",
        });
      }

      // Dates are compared as text in Philippine time, the zone deadlines use.
      const todayInManila = phToday();
      if (
        typeof due_date !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(due_date) ||
        Number.isNaN(Date.parse(due_date))
      ) {
        return res.status(400).json({
          message: "Due date must be a valid date (YYYY-MM-DD).",
        });
      }
      if (due_date < todayInManila) {
        return res.status(400).json({
          message: "The due date cannot be in the past.",
        });
      }
      // Optional: a later day for the intern to first see it (services/taskRelease.ts).
      const release = readReleaseDay(available_from, todayInManila, due_date);
      if ("problem" in release) {
        return res.status(400).json({ message: release.problem });
      }

      const intern = await pool.query(
        `SELECT 1 FROM students WHERE student_id = $1 AND supervisor_id = $2 AND is_active = TRUE`,
        [student_id, auth.id]
      );
      if (intern.rows.length === 0) {
        return res.status(403).json({
          message: "Tasks can only be assigned to your active interns.",
        });
      }
      if (typeof title !== "string" || !title.trim()) {
        return res.status(400).json({ message: "A task title is required." });
      }

      const supervisor = await pool.query(
        `SELECT name FROM supervisors WHERE supervisor_id = $1`,
        [auth.id]
      );
      if (req.file) {
        attachmentFileName = await savePrivateFile(req.file);
      }
      const result = await pool.query(
        `
      INSERT INTO tasks
        (student_id, title, description, assigned_by, assigned_by_id, priority, status, due_date, created_at,
         attachment_file, attachment_name, available_from)
      VALUES ($1, $2, $3, $4, $5, $6, 'Pending', $7, NOW(), $8, $9, $10::date)
      RETURNING *
      `,
        [
          student_id,
          title.trim(),
          description || null,
          supervisor.rows[0].name,
          auth.id,
          priority || "Medium",
          due_date,
          attachmentFileName ? `/uploads/${attachmentFileName}` : null,
          req.file ? req.file.originalname.slice(0, 200) : null,
          release.day,
        ]
      );
      taskSaved = true;

      // A task for a later day is announced on that day, by the release loop.
      if (!release.day) {
        await createNotification({
          studentId: String(student_id),
          title: "New task assigned",
          message: `"${title.trim()}" was assigned to you, due ${due_date}.`,
          type: "info",
          entity: { type: "task", id: result.rows[0]?.id },
        });
      }

      return res.status(201).json({
        message: release.day ? `Task scheduled. Your intern will see it on ${release.day}.` : "Task assigned.",
        task: { ...result.rows[0], scheduled: Boolean(release.day), release_day: release.day },
      });
    } catch (error) {
      if (attachmentFileName && !taskSaved) {
        await deletePrivateFile(attachmentFileName).catch((cleanupError) => {
          console.error("FAILED TO REMOVE UNRECORDED TASK ATTACHMENT:", cleanupError);
        });
      }
      console.error("ASSIGN TASK ERROR:", error);
      return res.status(500).json({
        message: "Failed to assign task.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | GET TASKS FOR A SUPERVISOR'S INTERNS (assign + review queue)
  |--------------------------------------------------------------------------
  */

  app.get(
    "/api/tasks/supervisor/:supervisorId",
    requireRole("supervisor"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const { supervisorId } = req.params;
        if (!auth || !sameId(auth.id, supervisorId)) {
          return res.status(403).json({ message: "You can only view your own task queue." });
        }

        const result = await pool.query(
          `
        SELECT
          t.*, s.name AS student_name,
          ${scheduledLater("t.")} AS scheduled,
          TO_CHAR(t.available_from, 'YYYY-MM-DD') AS release_day,
          (SELECT g.name FROM task_groups g WHERE g.id = t.task_group_id) AS team_name
        FROM tasks t
        INNER JOIN students s
          ON ${sqlSameId("s.student_id", "t.student_id")}
        WHERE ${sqlSameId("s.supervisor_id", "$1")}
          AND s.is_active = TRUE
        ORDER BY
          CASE t.status WHEN 'Submitted' THEN 0 ELSE 1 END,
          t.due_date ASC
        `,
          [supervisorId]
        );

        return res.json({ tasks: result.rows });
      } catch (error) {
        console.error("GET SUPERVISOR TASKS ERROR:", error);
        return res.status(500).json({
          message: "Failed to get tasks.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | SUBMIT A COMPLETED TASK (Student)
  |--------------------------------------------------------------------------
  */

  app.post(
    "/api/tasks/:id/submit",
    requireRole("student"),
    upload.single("attachment"),
    uploadQuota(pool, "task_file"),
    async (req, res) => {
      let uploadedFileName: string | undefined;
      let taskSaved = false;
      try {
        const auth = (req as AuthedRequest).auth;
        if (!auth || auth.role !== "student") {
          return res.status(401).json({ message: "Student login is required." });
        }
        const { id } = req.params;
        const { submission_notes } = req.body;

        let fileUrl: string | null = null;

        if (req.file) {
          uploadedFileName = await savePrivateFile(req.file);
          fileUrl = `/uploads/${uploadedFileName}`;
        }

        const result = await pool.query(
          `
        UPDATE tasks SET
          status = 'Submitted',
          submission_notes = $1,
          submission_file = COALESCE($2, submission_file),
          submitted_at = NOW()
        WHERE id = $3
          AND student_id = $4
          AND status IN ('Pending', 'In Progress')
          AND ${released()}
        RETURNING *
        `,
          [submission_notes || null, fileUrl, id, auth.id]
        );

        if (result.rows.length === 0) {
          if (uploadedFileName) {
            await deletePrivateFile(uploadedFileName).catch((error) => {
              console.error("FAILED TO REMOVE UNOWNED TASK ATTACHMENT:", error);
            });
          }
          return res.status(404).json({ message: "Task not found." });
        }

        const task = result.rows[0];
        taskSaved = true;

        // The intern may have been reassigned since the task was given.
        const reviewer = await pool.query<{ supervisor_id: string | null }>(
          `SELECT supervisor_id FROM students WHERE student_id = $1`,
          [auth.id]
        );
        const reviewerId = reviewer.rows[0]?.supervisor_id || task.assigned_by_id;
        if (reviewerId) {
          await createNotification({
            supervisorId: String(reviewerId),
            entity: { type: "task", id: task?.id },
            title: "Task submitted",
            message: `A student submitted "${task.title}" for your review.`,
            type: "info",
          });
        }

        await markActed(pool, String(task.student_id ?? (req as AuthedRequest).auth?.id), { entity: { type: "task", id: task.id } });
        return res.json({
          message: "Task submitted for review.",
          task,
        });
      } catch (error) {
        if (uploadedFileName && !taskSaved) {
          await deletePrivateFile(uploadedFileName).catch((cleanupError) => {
            console.error("FAILED TO REMOVE UNRECORDED TASK ATTACHMENT:", cleanupError);
          });
        }
        console.error("SUBMIT TASK ERROR:", error);
        return res.status(500).json({
          message: "Failed to submit task.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | REVIEW A SUBMITTED TASK (Supervisor)
  |--------------------------------------------------------------------------
  */

  app.patch(
    "/api/tasks/:id/review",
    requireRole("supervisor"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        if (!auth || auth.role !== "supervisor") {
          return res.status(401).json({ message: "Supervisor login is required." });
        }
        const { id } = req.params;
        const { status, review_notes, review_rating } = req.body;
        // Iteration 12: decided by someone else since it was opened? Say so, with how it is now.
        const stale = await staleDecision(pool, "task", String(id), req.body, auth);
        if (stale) return res.status(409).json(stale);

        if (!["Reviewed", "In Progress"].includes(status)) {
          return res.status(400).json({
            message:
              "Status must be 'Reviewed' (approve) or 'In Progress' (send back for revision).",
          });
        }
        if (
          review_rating !== undefined &&
          review_rating !== null &&
          (!Number.isInteger(Number(review_rating)) ||
            Number(review_rating) < 1 ||
            Number(review_rating) > 5)
        ) {
          return res.status(400).json({
            message: "Review rating must be between 1 and 5.",
          });
        }

        const result = await pool.query(
          `
        UPDATE tasks t SET
          status = $1,
          review_notes = $2,
          review_rating = $3,
          reviewed_at = NOW()
        FROM students s
        WHERE t.id = $4
          AND s.student_id = t.student_id
          AND s.supervisor_id = $5
          AND t.status = 'Submitted'
        RETURNING t.*
        `,
          [status, review_notes || null, review_rating ?? null, id, auth.id]
        );

        if (result.rows.length === 0) {
          const current = await pool.query(
            `SELECT 1 FROM tasks t JOIN students s ON s.student_id = t.student_id
           WHERE t.id = $1 AND s.supervisor_id = $2`,
            [id, auth.id]
          );
          if (current.rows.length > 0) {
            return res.status(409).json({
              message: "This task is no longer waiting for review. It was already reviewed, or the intern's submission changed.",
            });
          }
          return res.status(404).json({ message: "Submitted task not found for your assigned interns." });
        }

        const task = result.rows[0];

        await createNotification({
          studentId: task.student_id,
          entity: { type: "task", id: task.id },
          title:
            status === "Reviewed" ? "Task reviewed" : "Revisions requested",
          message:
            status === "Reviewed"
              ? `"${task.title}" has been reviewed and marked complete.`
              : `"${task.title}" needs revisions before it can be approved.${
                review_notes ? ` Note: ${review_notes}` : ""
              }`,
          type: status === "Reviewed" ? "success" : "warning",
        });

        return res.json({
          message: "Task review saved.",
          task,
        });
      } catch (error) {
        console.error("REVIEW TASK ERROR:", error);
        return res.status(500).json({
          message: "Failed to review task.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );
}
