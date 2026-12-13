/*
| Evaluations and feedback, and the supervisor and coordinator notifications.
|
| G-4: cut out of server.ts unchanged. server.ts calls registerEvaluationRoutes at
| the same point in its route order as before.
*/
import type { Express } from "express";
import type { ServerDeps, AuthedRequest } from "../server";
import { currentScope, traineeInScope } from "../auth/scope";
import { sameId } from "../services/ids";

export function registerEvaluationRoutes(app: Express, deps: Pick<ServerDeps, "accountTables" | "createNotification" | "notificationList" | "notifyCoordinators" | "pool" | "requireCoordinator" | "requireRole" | "studentScope">): void {
  const { accountTables, createNotification, notificationList, notifyCoordinators, pool, requireCoordinator, requireRole, studentScope } = deps;

  /*
  |--------------------------------------------------------------------------
  | EVALUATION & FEEDBACK
  |--------------------------------------------------------------------------
  */

  app.post(
    "/api/evaluations",
    requireRole(["student", "supervisor", "coordinator"]),
    async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const { student_id, category, rating, comments } = req.body;

      // Plan B Task 9: a coordinator rates only a trainee inside their grant; one
      // outside it is "not found", as one that does not exist is, before the body is read.
      if (auth?.role === "coordinator" && student_id && !(await traineeInScope(pool, currentScope(), String(student_id)))) {
        return res.status(404).json({ message: "Student not found." });
      }

      if (!auth || !student_id || !rating) {
        return res.status(400).json({
          message:
            "student_id and rating are required.",
        });
      }

      if (!Number.isInteger(Number(rating)) || Number(rating) < 1 || Number(rating) > 5) {
        return res.status(400).json({
          message: "Rating must be between 1 and 5.",
        });
      }

      const evaluatorType =
        auth.role === "coordinator" ? "teacher" : auth.role;
      if (auth.role === "student" && !sameId(auth.id, String(student_id))) {
        return res.status(403).json({
          message: "Students can only submit feedback about their own placement.",
        });
      }
      if (auth.role === "supervisor") {
        const assignedStudent = await pool.query(
          `SELECT 1 FROM students WHERE student_id = $1 AND supervisor_id = $2 AND is_active = TRUE`,
          [student_id, auth.id]
        );
        if (assignedStudent.rows.length === 0) {
          return res.status(403).json({
            message: "You can only evaluate your assigned interns.",
          });
        }
      }

      const targetStudent = await pool.query(
        `SELECT 1 FROM students WHERE student_id = $1 AND is_active = TRUE`,
        [student_id]
      );
      if (targetStudent.rows.length === 0) {
        return res.status(404).json({ message: "Student not found." });
      }
      // A student's rating of their placement feeds the company averages and
      // alerts every coordinator, so one a day is enough: a double tap or a
      // run of repeats must not flood either.
      if (auth.role === "student") {
        const sentToday = await pool.query(
          `
        SELECT 1 FROM evaluations
        WHERE evaluator_type = 'student' AND evaluator_id = $1 AND eval_date = CURRENT_DATE
        LIMIT 1
        `,
          [auth.id]
        );
        if (sentToday.rows.length > 0) {
          return res.status(409).json({
            message: "You already sent feedback today. You can send more tomorrow.",
          });
        }
      }
      const { table: evaluatorTable, idColumn: evaluatorIdColumn } =
        accountTables[auth.role];
      const evaluator = await pool.query<{ name: string }>(
        `SELECT name FROM ${evaluatorTable} WHERE ${evaluatorIdColumn} = $1`,
        [auth.id]
      );
      const result = await pool.query(
        `
      INSERT INTO evaluations
        (student_id, evaluator_type, evaluator_id, evaluator_name, category, rating, comments)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *
      `,
        [
          student_id,
          evaluatorType,
          auth.id,
          evaluator.rows[0]?.name || null,
          category || "Overall Performance",
          rating,
          comments || null,
        ]
      );

      if (evaluatorType !== "student") {
        await createNotification({
          studentId: String(student_id),
          title: "New evaluation received",
          message: `You received a new ${category || "performance"} evaluation.`,
          type: "evaluation",
        });
      } else {
        await notifyCoordinators({ studentId: String(student_id) }, {
          title: "New company feedback",
          message: `${evaluator.rows[0]?.name || "A student"} rated their training experience ${rating} out of 5.`,
          type: "evaluation",
        });
      }

      return res.status(201).json({
        message: "Evaluation submitted.",
        evaluation: result.rows[0],
      });
    } catch (error) {
      console.error("SUBMIT EVALUATION ERROR:", error);
      return res.status(500).json({
        message: "Failed to submit evaluation.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    }
  );

  // scope: studentScope() reads the reader's scope into the filters (readStudentFilters); scope.ofStudent keeps their own trainees' evaluations (homes.test.cjs).
  app.get(
    "/api/coordinator/evaluations",
    requireCoordinator,
    async (req, res) => {
      try {
        const scope = studentScope(req.query);
        if ("problem" in scope) return res.status(400).json({ message: scope.problem });
        const result = await scope.query(
          `
        SELECT e.*, s.name AS student_name, s.company, s.program,
               (e.evaluator_type = 'teacher' AND e.evaluator_id = $1) AS mine
        FROM evaluations e
        LEFT JOIN students s ON s.student_id::text = e.student_id::text
        WHERE TRUE${scope.ofStudent("e.student_id")}
        ORDER BY e.created_at DESC
        LIMIT 200
        `,
          [(req as AuthedRequest).auth?.id || ""]
        );

        return res.json({ evaluations: result.rows });
      } catch (error) {
        console.error("COORDINATOR EVALUATIONS ERROR:", error);
        return res.status(500).json({
          message: "Failed to load evaluations.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  app.get(
    "/api/evaluations/student/:studentId",
    requireRole(["student", "supervisor"]),
    async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const { studentId } = req.params;
      if (!auth) {
        return res.status(401).json({ message: "Login is required." });
      }
      if (auth.role === "student" && !sameId(auth.id, studentId)) {
        return res.status(403).json({ message: "You can only view your own evaluations." });
      }
      if (auth.role === "supervisor") {
        const assignedStudent = await pool.query(
          `SELECT 1 FROM students WHERE student_id = $1 AND supervisor_id = $2`,
          [studentId, auth.id]
        );
        if (assignedStudent.rows.length === 0) {
          return res.status(403).json({ message: "You can only view your assigned interns." });
        }
      }
      // A student's own feedback about their placement is written for the
      // coordinator, so it is not shown to the supervisor it may be about.
      const result = await pool.query(
        `
      SELECT *, (evaluator_type = $2 AND evaluator_id = $3) AS mine
      FROM evaluations
      WHERE student_id = $1
        AND ($2 = 'student' OR evaluator_type <> 'student')
      ORDER BY created_at DESC
      `,
        [studentId, auth.role, auth.id]
      );

      return res.json({ evaluations: result.rows });
    } catch (error) {
      console.error("GET EVALUATIONS ERROR:", error);
      return res.status(500).json({
        message: "Failed to get evaluations.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | ROLE-BASED NOTIFICATIONS — SUPERVISOR & COORDINATOR
  |--------------------------------------------------------------------------
  */

  app.get(
    "/api/notifications/supervisor/:supervisorId",
    requireRole("supervisor"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const { supervisorId } = req.params;
        if (!auth || !sameId(auth.id, supervisorId)) {
          return res.status(403).json({
            message: "You can only view your own notifications.",
          });
        }

        return res.json(await notificationList(req, "supervisor_id", auth.id, "LIMIT 100"));
      } catch (error) {
        console.error("GET SUPERVISOR NOTIFICATIONS ERROR:", error);
        return res.status(500).json({
          message: "Failed to get notifications.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  app.get(
    "/api/notifications/coordinator/:coordinatorId",
    requireRole("coordinator"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const { coordinatorId } = req.params;
        if (!auth || !sameId(auth.id, coordinatorId)) {
          return res.status(403).json({
            message: "You can only view your own notifications.",
          });
        }

        return res.json(await notificationList(req, "coordinator_id", auth.id, "LIMIT 100"));
      } catch (error) {
        console.error("GET COORDINATOR NOTIFICATIONS ERROR:", error);
        return res.status(500).json({
          message: "Failed to get notifications.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );
}
