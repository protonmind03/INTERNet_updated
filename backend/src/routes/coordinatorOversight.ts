/*
| The coordinator's dashboard, a term's students, monitoring, complaint oversight and analytics.
|
| G-4: cut out of server.ts unchanged. server.ts calls registerCoordinatorOversightRoutes at
| the same point in its route order as before.
*/
import type { Express } from "express";
import type { ServerDeps, AuthedRequest, StudentScope } from "../server";
import type { QueryResult } from "pg";
import { concernScopeCondition, currentScope, scopeCondition, supervisorScopeSql } from "../auth/scope";
import { readRange } from "../services/analyticsRange";
import { sqlSameId } from "../services/ids";
import { phToday } from "../services/phTime";
import { bindFilters, concernInScope, filterConditions, filterOfStudent, readStudentFilters, type StudentFilters } from "../services/studentScope";
import { released } from "../services/taskRelease";

export function registerCoordinatorOversightRoutes(app: Express, deps: Pick<ServerDeps, "STALE_PENDING_DAYS" | "createNotification" | "flaggedLogCondition" | "listQuery" | "missingTimeoutCondition" | "openRejectionCondition" | "pool" | "requireCoordinator" | "stalePendingCondition" | "studentScope">): void {
  const { STALE_PENDING_DAYS, createNotification, flaggedLogCondition, listQuery, missingTimeoutCondition, openRejectionCondition, pool, requireCoordinator, stalePendingCondition, studentScope } = deps;

  /*
  |--------------------------------------------------------------------------
  | COORDINATOR DASHBOARD
  |--------------------------------------------------------------------------
  */

  /*
  |--------------------------------------------------------------------------
  | ATTENDANCE DISCREPANCY RULES (Feature 4: flagged discrepancies)
  |--------------------------------------------------------------------------
  |
  | A log is flagged when any of these is true:
  |  - Rejected:        the supervisor rejected the log.
  |  - Missing time-out: the log is from an earlier day and was never closed.
  |  - Stale pending:   the log has waited more than STALE_PENDING_DAYS days
  |                     for supervisor verification.
  |
  */











  app.get(
    "/api/coordinator/discrepancies",
    requireCoordinator,
    async (req, res) => {
      try {
        const studentId =
          typeof req.query.student_id === "string" && req.query.student_id.trim()
            ? req.query.student_id.trim()
            : null;
        // Phase 1.6: a scoped coordinator sees only their students' flagged logs.
        const inScope = scopeCondition("a.student_id", 1);
        const result = await listQuery(req, { order: "date DESC, id DESC", search: ["student_name", "student_id", "company", "supervisor_name"], status: "status", date: "date" },
          `
        SELECT
          a.id,
          a.student_id,
          s.name AS student_name,
          s.company,
          sup.name AS supervisor_name,
          TO_CHAR(a.date, 'YYYY-MM-DD') AS date,
          a.time_in,
          a.break_time,
          a.break_end_time,
          a.time_out,
          a.hours,
          a.note,
          a.status,
          a.image_url,
          a.review_notes,
          a.correction_note,
          (a.offline_time_in_request IS NOT NULL) AS offline_time_in,
          a.offline_attestation,
          ARRAY_REMOVE(ARRAY[
            CASE WHEN ${openRejectionCondition("a")} THEN 'Rejected by supervisor' END,
            CASE WHEN ${missingTimeoutCondition("a")} THEN 'No time-out recorded' END,
            CASE WHEN ${stalePendingCondition("a")}
              THEN 'Unverified for more than ${STALE_PENDING_DAYS} days' END
          ], NULL) AS reasons
        FROM attendance a
        INNER JOIN students s ON s.student_id = a.student_id
        LEFT JOIN supervisors sup ON sup.supervisor_id = s.supervisor_id
        WHERE ${flaggedLogCondition("a")}
          AND s.is_active = TRUE
          AND ($1::text IS NULL OR a.student_id = $1)${inScope.sql}
        ORDER BY a.date DESC, a.id DESC
        `,
          [studentId, ...inScope.values]
        );
        return res.json({ discrepancies: result.rows, ...result.page });
      } catch (error) {
        console.error("COORDINATOR DISCREPANCIES ERROR:", error);
        return res.status(500).json({ message: "Failed to load flagged logs." });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | ONE TERM'S STUDENTS
  |--------------------------------------------------------------------------
  |
  | The dashboard and Analytics count every active student unless the
  | request names a term: its id, or "none" for students with no term. The
  | value is checked to be exactly one of those before it is put into the
  | SQL, so the pieces below never carry anything the caller typed.
  |
  |   sql        added to a condition on the students alias `s`
  |   plain      the same, for a query on `students` with no alias
  |   query      runs a query that uses them, binding the filter values
  |   ofStudent  for a table with only a student_id column: "<column> is one
  |              of this term's students"
  |
  */





  app.get(
    "/api/coordinator/dashboard",
    requireCoordinator,
    async (req, res) => {
      try {
        const scope = studentScope(req.query);
        if ("problem" in scope) return res.status(400).json({ message: scope.problem });

        const [
          studentCount,
          supervisorCount,
          pendingAttendance,
          flagged,
          pendingComplaints,
          taskStats,
          hoursStats,
          todayStats,
          hoursTrend,
        ] = await Promise.all([
          scope.query(
            `SELECT COUNT(*) FILTER (WHERE is_active) AS active, COUNT(*) AS total FROM students WHERE TRUE${scope.plain}`
          ),
          // Plan B Task 10: the supervisors inside the reader's scope (auth/scope.ts), not every campus's.
          (() => {
            const supervisorsInScope = supervisorScopeSql(currentScope(), "sup", 0);
            return pool.query(
              `SELECT COUNT(*) FILTER (WHERE sup.is_active) AS active, COUNT(*) AS total FROM supervisors sup WHERE ${supervisorsInScope.sql}`,
              supervisorsInScope.values
            );
          })(),
          scope.query(
            `SELECT COUNT(*) AS count FROM attendance a
           JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
           WHERE a.status = 'Pending'`
          ),
          scope.query(
            `SELECT COUNT(*) AS count FROM attendance a
           JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
           WHERE ${flaggedLogCondition("a")}`
          ),
          // The concerns about the reader's own trainees, as the Concerns page lists them.
          scope.query(
            `SELECT COUNT(*) AS count FROM complaints c WHERE c.status = 'Pending' AND ${concernInScope(scope.filters, "c")}`
          ),
          scope.query(
            `
          SELECT
            COUNT(*) FILTER (WHERE status = 'Submitted') AS awaiting_review,
            COUNT(*) FILTER (WHERE status = 'Reviewed') AS completed,
            COUNT(*) AS total
          FROM tasks t
          JOIN students s ON s.student_id = t.student_id AND s.is_active = TRUE${scope.sql}
          `
          ),
          scope.query(
            `SELECT COALESCE(SUM(a.hours), 0) AS total_hours FROM attendance a
           JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
           WHERE a.status = 'Verified'`
          ),
          // Today at a glance: who has timed in, who is still on the clock,
          // who filed an absence, and the hours verified over the past week.
          scope.query(
            `
          SELECT
            (SELECT COUNT(DISTINCT a.student_id) FROM attendance a
              JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
              WHERE a.date = CURRENT_DATE) AS timed_in,
            (SELECT COUNT(*) FROM attendance a
              JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
              WHERE a.date = CURRENT_DATE AND a.time_out IS NULL) AS on_the_clock,
            (SELECT COUNT(*) FROM absences b
              JOIN students s ON s.student_id = b.student_id AND s.is_active = TRUE${scope.sql}
              WHERE b.date = CURRENT_DATE) AS absent,
            (SELECT COALESCE(SUM(a.hours), 0) FROM attendance a
              JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
              WHERE a.status = 'Verified' AND a.date > CURRENT_DATE - 7) AS week_hours
          `
          ),
          // Verified hours for each of the last 14 days, quiet days included.
          scope.query(
            `
          SELECT
            TO_CHAR(d.day, 'YYYY-MM-DD') AS day,
            COALESCE(SUM(a.hours) FILTER (WHERE a.status = 'Verified'), 0) AS hours,
            COUNT(a.id) AS logs
          FROM generate_series(CURRENT_DATE - 13, CURRENT_DATE, INTERVAL '1 day') AS d(day)
          LEFT JOIN (
            attendance a
            JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
          ) ON a.date = d.day::date
          GROUP BY d.day
          ORDER BY d.day
          `
          ),
        ]);

        return res.json({
          today: {
            timedIn: Number(todayStats.rows[0].timed_in),
            onTheClock: Number(todayStats.rows[0].on_the_clock),
            absent: Number(todayStats.rows[0].absent),
          },
          weekHours: Number(todayStats.rows[0].week_hours),
          hoursTrend: hoursTrend.rows.map((row) => ({
            day: row.day,
            hours: Number(row.hours),
            logs: Number(row.logs),
          })),
          students: {
            active: Number(studentCount.rows[0].active),
            total: Number(studentCount.rows[0].total),
          },
          supervisors: {
            active: Number(supervisorCount.rows[0].active),
            total: Number(supervisorCount.rows[0].total),
          },
          pendingAttendance: Number(pendingAttendance.rows[0].count),
          flaggedAttendance: Number(flagged.rows[0].count),
          pendingComplaints: Number(pendingComplaints.rows[0].count),
          tasks: {
            awaitingReview: Number(taskStats.rows[0].awaiting_review),
            completed: Number(taskStats.rows[0].completed),
            total: Number(taskStats.rows[0].total),
          },
          totalHoursLogged: Number(hoursStats.rows[0].total_hours),
        });
      } catch (error) {
        console.error("COORDINATOR DASHBOARD ERROR:", error);
        return res.status(500).json({
          message: "Failed to load coordinator dashboard.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | COORDINATOR MONITORING (per-student progress + flagged logs)
  |--------------------------------------------------------------------------
  */

  // scope: studentScope() reads the reader's scope into the filters; scope.sql keeps their own trainees, scopeCondition their concerns (homes.test.cjs).
  app.get(
    "/api/coordinator/monitoring",
    requireCoordinator,
    async (req, res) => {
      try {
        // Optional date range. Without it the answer is exactly what it has
        // always been. With it, each student also gets the verified hours and
        // the number of logs dated inside the range; overall progress and the
        // attention counts stay whole, because a requirement is met over the
        // whole placement and a problem does not go away by narrowing dates.
        const isDate = (value: unknown): value is string =>
          typeof value === "string" &&
          /^\d{4}-\d{2}-\d{2}$/.test(value) &&
          !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
        const from = req.query.from === undefined || req.query.from === "" ? null : req.query.from;
        const to = req.query.to === undefined || req.query.to === "" ? null : req.query.to;
        if ((from !== null && !isDate(from)) || (to !== null && !isDate(to))) {
          return res.status(400).json({ message: "Dates must be written as YYYY-MM-DD." });
        }
        if (from !== null && to !== null && from > to) {
          return res.status(400).json({ message: "The start date must not be after the end date." });
        }
        const hasPeriod = from !== null || to !== null;

        // Optional: which students (term, college, program, block, company, supervisor).
        const scope = studentScope(req.query);
        if ("problem" in scope) return res.status(400).json({ message: scope.problem });

        // Attendance and task aggregates are computed in separate LATERAL
        // subqueries. Joining both tables in one GROUP BY multiplies rows
        // (each log x each task) and inflated hours and counts.
        const result = await scope.query(
          `
        SELECT
          s.student_id, s.name, s.program, s.company, s.required_hours,
          s.completed_at,
          sup.name AS supervisor_name,
          prog.short_code AS program_code,
          CASE WHEN blk.id IS NULL THEN NULL
               ELSE blkprog.short_code || ' ' || blk.year_level || UPPER(TRIM(blk.section)) END AS block_name,
          att.hours_rendered,
          att.pending_logs,
          att.rejected_logs,
          att.missing_timeout_logs,
          att.stale_pending_logs,
          att.flagged_logs,
          att.last_log_date,
          att.period_hours,
          att.period_logs,
          tk.active_tasks,
          tk.tasks_awaiting_review,
          tk.overdue_tasks
        FROM students s
        LEFT JOIN supervisors sup
          ON ${sqlSameId("sup.supervisor_id", "s.supervisor_id")}
        LEFT JOIN programs prog ON prog.id = s.program_id
        LEFT JOIN blocks blk ON blk.id = s.block_id
        LEFT JOIN programs blkprog ON blkprog.id = blk.program_id
        LEFT JOIN LATERAL (
          SELECT
            COALESCE(SUM(a.hours) FILTER (WHERE a.status = 'Verified'), 0) AS hours_rendered,
            COUNT(*) FILTER (WHERE a.status = 'Pending') AS pending_logs,
            COUNT(*) FILTER (WHERE ${openRejectionCondition("a")}) AS rejected_logs,
            COUNT(*) FILTER (WHERE ${missingTimeoutCondition("a")}) AS missing_timeout_logs,
            COUNT(*) FILTER (WHERE ${stalePendingCondition("a")}) AS stale_pending_logs,
            COUNT(*) FILTER (WHERE ${flaggedLogCondition("a")}) AS flagged_logs,
            TO_CHAR(MAX(a.date), 'YYYY-MM-DD') AS last_log_date,
            COALESCE(SUM(a.hours) FILTER (
              WHERE a.status = 'Verified'
                AND ($1::date IS NULL OR a.date >= $1::date)
                AND ($2::date IS NULL OR a.date <= $2::date)
            ), 0) AS period_hours,
            COUNT(*) FILTER (
              WHERE ($1::date IS NULL OR a.date >= $1::date)
                AND ($2::date IS NULL OR a.date <= $2::date)
            ) AS period_logs
          FROM attendance a
          WHERE ${sqlSameId("a.student_id", "s.student_id")}
        ) att ON TRUE
        LEFT JOIN LATERAL (
          SELECT
            COUNT(*) FILTER (WHERE t.status IN ('Pending', 'In Progress')) AS active_tasks,
            COUNT(*) FILTER (WHERE t.status = 'Submitted') AS tasks_awaiting_review,
            COUNT(*) FILTER (
              WHERE t.status IN ('Pending', 'In Progress') AND t.due_date < CURRENT_DATE
            ) AS overdue_tasks
          FROM tasks t
          WHERE ${sqlSameId("t.student_id", "s.student_id")}
            AND ${released("t.")}
        ) tk ON TRUE
        WHERE s.is_active = TRUE${scope.sql}
        ORDER BY s.name ASC
        `,
          [from, to]
        );

        const students = result.rows.map(({ period_hours, period_logs, ...row }) => ({
          ...row,
          ...(hasPeriod
            ? { period_hours: Number(period_hours), period_logs: Number(period_logs) }
            : {}),
          hours_rendered: Number(row.hours_rendered),
          pending_logs: Number(row.pending_logs),
          rejected_logs: Number(row.rejected_logs),
          missing_timeout_logs: Number(row.missing_timeout_logs),
          stale_pending_logs: Number(row.stale_pending_logs),
          flagged_logs: Number(row.flagged_logs),
          active_tasks: Number(row.active_tasks),
          tasks_awaiting_review: Number(row.tasks_awaiting_review),
          overdue_tasks: Number(row.overdue_tasks),
          completion: row.required_hours
            ? Math.min(
                100,
                Math.round(
                  (Number(row.hours_rendered) / Number(row.required_hours)) *
                    100
                )
              )
            : 0,
        }));

        return res.json(hasPeriod ? { students, period: { from, to } } : { students });
      } catch (error) {
        console.error("COORDINATOR MONITORING ERROR:", error);
        return res.status(500).json({
          message: "Failed to load monitoring data.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | COORDINATOR COMPLAINT OVERSIGHT
  |--------------------------------------------------------------------------
  */

  /*
  | How many concerns each status tile of the Concerns page would show
  | (system pass), for the same search as the list, in one query.
  */
  app.get(
    "/api/coordinator/complaints/counts",
    requireCoordinator,
    async (req, res) => {
      try {
        const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
        if (query.length > 100) return res.status(400).json({ message: "Search query must be 100 characters or fewer." });
        // Phase 1.6: a scoped coordinator counts only their concerns (auth/scope.ts concernScopeSql: about their students, or naming none, filed by a supervisor they see).
        const inScope = concernScopeCondition("c", 1);
        const result = await pool.query<{ status: string; count: number }>(
          `
        SELECT c.status, COUNT(*)::int AS count
        FROM complaints c
        LEFT JOIN students s ON s.student_id::text = c.student_id::text
        LEFT JOIN supervisors sup ON sup.supervisor_id::text = c.filed_by_supervisor_id::text
        WHERE ($1::text IS NULL
            OR c.id::text ILIKE $1
            OR c.student_id::text ILIKE $1
            OR c.category ILIKE $1
            OR c.description ILIKE $1
            OR COALESCE(c.reported_student_name, '') ILIKE $1
            OR COALESCE(c.company_name, '') ILIKE $1
            OR COALESCE(c.supervisor_name, '') ILIKE $1
            OR COALESCE(s.name, sup.name, '') ILIKE $1
            OR c.created_at::text ILIKE $1)
          ${inScope.sql}
        GROUP BY c.status
        `,
          [query ? `%${query}%` : null, ...inScope.values]
        );
        const counts: Record<string, number> = { all: 0, Pending: 0, "In Review": 0, Resolved: 0, Dismissed: 0 };
        for (const row of result.rows) {
          counts[row.status] = (counts[row.status] ?? 0) + row.count;
          counts.all += row.count;
        }
        return res.json({ counts });
      } catch (error) {
        console.error("COMPLAINT COUNTS ERROR:", error);
        return res.status(500).json({ message: "Failed to count concerns." });
      }
    }
  );

  app.get(
    "/api/coordinator/complaints",
    requireCoordinator,
    async (req, res) => {
      try {
        const status = req.query.status as string | undefined;
        const query = typeof req.query.q === "string" ? req.query.q.trim() : "";

        if (query.length > 100) {
          return res.status(400).json({
            message: "Search query must be 100 characters or fewer.",
          });
        }

        // Phase 1.6: a scoped coordinator sees only their concerns (auth/scope.ts concernScopeSql: about their students, or naming none, filed by a supervisor they see).
        const inScope = concernScopeCondition("c", 2);
        const result = await listQuery(req, { order: "created_at DESC, id DESC", date: "created_at" },
          `
        SELECT
          c.id, c.student_id, c.filed_by_supervisor_id,
          COALESCE(s.name, sup.name) AS filed_by_name,
          CASE WHEN c.filed_by_supervisor_id IS NOT NULL THEN 'supervisor' ELSE 'student' END AS filed_by_role,
          c.report_type, c.reported_student_name, c.reported_student_id, c.reported_program_section,
          c.supervisor_name, c.company_name, c.category, c.description,
          c.evidence_url, c.status, c.resolved_by, c.resolution_notes,
          c.resolved_at, c.created_at, c.updated_at
        FROM complaints c
        LEFT JOIN students s ON s.student_id::text = c.student_id::text
        LEFT JOIN supervisors sup ON sup.supervisor_id::text = c.filed_by_supervisor_id::text
        WHERE ($1::text IS NULL OR c.status = $1)
          AND ($2::text IS NULL
            OR c.id::text ILIKE $2
            OR c.student_id::text ILIKE $2
            OR c.category ILIKE $2
            OR c.description ILIKE $2
            OR COALESCE(c.reported_student_name, '') ILIKE $2
            OR COALESCE(c.company_name, '') ILIKE $2
            OR COALESCE(c.supervisor_name, '') ILIKE $2
            OR COALESCE(s.name, sup.name, '') ILIKE $2
            OR c.created_at::text ILIKE $2)
          ${inScope.sql}
        ORDER BY c.created_at DESC
        `,
          [status || null, query ? `%${query}%` : null, ...inScope.values]
        );

        return res.json({ complaints: result.rows, ...result.page });
      } catch (error) {
        console.error("COORDINATOR COMPLAINTS ERROR:", error);
        return res.status(500).json({
          message: "Failed to load concerns.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  app.patch(
    "/api/coordinator/complaints/:id/resolve",
    requireCoordinator,
    async (req: AuthedRequest, res) => {
      try {
        const { id } = req.params;
        const { status, resolution_notes } = req.body;

        if (!["In Review", "Resolved", "Dismissed"].includes(status)) {
          return res.status(400).json({
            message:
              "Status must be 'In Review', 'Resolved', or 'Dismissed'.",
          });
        }

        // Re-saving a closed complaint replaces its note; keep the old one in
        // the conversation so the record of what was decided is not lost.
        const earlier = await pool.query<{ status: string; resolution_notes: string | null }>(
          `SELECT status, resolution_notes FROM complaints WHERE id = $1`,
          [id]
        );
        const previousNote = earlier.rows[0]?.resolution_notes?.trim();
        if (
          previousNote &&
          ["Resolved", "Dismissed"].includes(earlier.rows[0].status) &&
          typeof resolution_notes === "string" &&
          resolution_notes.trim() &&
          resolution_notes.trim() !== previousNote
        ) {
          await pool
            .query(
              `INSERT INTO complaint_messages (complaint_id, author_role, author_id, author_name, message)
             VALUES ($1, 'coordinator', $2, 'OJT Coordinator', $3)`,
              [id, req.auth?.id || "coordinator", `Earlier note (${earlier.rows[0].status.toLowerCase()}): ${previousNote}`]
            )
            .catch((error) => console.error("KEEP RESOLUTION NOTE ERROR:", error));
        }

        const result = await pool.query(
          `
        UPDATE complaints SET
          status = $1::text,
          resolution_notes = COALESCE($2::text, resolution_notes),
          resolved_by = $3,
          resolved_at = CASE WHEN $1::text IN ('Resolved', 'Dismissed') THEN NOW() ELSE resolved_at END
        WHERE id = $4
        RETURNING *
        `,
          [
            status,
            resolution_notes || null,
            req.auth?.id || "OJT Coordinator",
            id,
          ]
        );

        if (result.rows.length === 0) {
          return res.status(404).json({ message: "Concern not found." });
        }

        const complaint = result.rows[0];

        if (complaint.student_id) {
          await createNotification({
            studentId: complaint.student_id,
            entity: { type: "complaint", id: complaint.id },
            title: `Concern ${status.toLowerCase()}`,
            message: `Your concern (${complaint.category}) is now ${status.toLowerCase()}.`,
            type: status === "Resolved" ? "success" : "info",
          });
        }

        if (complaint.filed_by_supervisor_id) {
          await createNotification({
            supervisorId: complaint.filed_by_supervisor_id,
            entity: { type: "complaint", id: complaint.id },
            title: `Concern ${status.toLowerCase()}`,
            message: `Your concern (${complaint.category}) is now ${status.toLowerCase()}.`,
            type: status === "Resolved" ? "success" : "info",
          });
        }

        return res.json({
          message: "Concern updated.",
          complaint,
        });
      } catch (error) {
        console.error("RESOLVE COMPLAINT ERROR:", error);
        return res.status(500).json({
          message: "Failed to update the concern.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | COORDINATOR ANALYTICS
  |--------------------------------------------------------------------------
  |
  | Every figure here counts active students only, the same rule the
  | dashboard and Monitoring use, so the three pages never disagree.
  |
  | `?days=14|30|90` sets the period for the attendance figures. Progress,
  | tasks, companies, complaints and evaluations are totals to date.
  |
  */


  // Each active student's verified hours and how far that is toward their
  // requirement (0 to 100).
  const studentProgressCte = (scope = "") => `
  progress AS (
    SELECT
      s.student_id,
      NULLIF(TRIM(s.company), '') AS company,
      hrs.hours,
      CASE
        WHEN COALESCE(s.required_hours, 0) > 0
        THEN LEAST(100, hrs.hours / s.required_hours * 100)
        ELSE 0
      END AS percent
    FROM students s
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(a.hours), 0)::numeric AS hours
      FROM attendance a
      WHERE a.student_id = s.student_id AND a.status = 'Verified'
    ) hrs
    WHERE s.is_active = TRUE${scope}
  )
`;

  // scope: studentScope() reads the reader's scope into the filters; every query takes scope.sql or scope.ofStudent (Plan B Task 10 check).
  app.get(
    "/api/coordinator/analytics",
    requireCoordinator,
    async (req, res) => {
      try {
        const scope = studentScope(req.query);
        if ("problem" in scope) return res.status(400).json({ message: scope.problem });
        // The days covered: "the last N days", or any first and last day (services/analyticsRange.ts).
        const range = readRange(
          req.query as Record<string, unknown>,
          phToday()
        );
        if ("problem" in range) return res.status(400).json({ message: range.problem });
        const days = range.days;

        const [
          trend,
          grouped,
          period,
          progress,
          companies,
          companyRatings,
          companyComplaints,
          complaintsByCategory,
          taskFunnel,
          evaluationSummary,
        ] = await Promise.all([
          // One row for every day of the period, including days with no logs,
          // so the chart's spacing is true to the calendar.
          scope.query(
            `
          SELECT
            TO_CHAR(d.day, 'YYYY-MM-DD') AS day,
            COUNT(a.id) AS logs,
            COALESCE(SUM(a.hours) FILTER (WHERE a.status = 'Verified'), 0) AS hours,
            COUNT(DISTINCT a.student_id) AS students
          FROM generate_series($1::date, $2::date, INTERVAL '1 day') AS d(day)
          LEFT JOIN (
            attendance a
            JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
          ) ON a.date = d.day::date
          GROUP BY d.day
          ORDER BY d.day
          `,
            [range.from, range.to]
          ),
          // The same days added up for the chart: by day, by week (Monday first)
          // or by month. A group at either end holds only its days inside the range.
          scope.query(
            `
          SELECT
            TO_CHAR(MIN(d.day), 'YYYY-MM-DD') AS start,
            TO_CHAR(MAX(d.day), 'YYYY-MM-DD') AS "end",
            COUNT(a.id) AS logs,
            COALESCE(SUM(a.hours) FILTER (WHERE a.status = 'Verified'), 0) AS hours,
            COUNT(DISTINCT a.student_id) AS students
          FROM generate_series($1::date, $2::date, INTERVAL '1 day') AS d(day)
          LEFT JOIN (
            attendance a
            JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
          ) ON a.date = d.day::date
          GROUP BY DATE_TRUNC($3::text, d.day)
          ORDER BY MIN(d.day)
          `,
            [range.from, range.to, range.group]
          ),
          // This period beside the one before it, for the change figures.
          scope.query(
            `
          SELECT
            COALESCE(SUM(a.hours) FILTER (WHERE a.status = 'Verified' AND a.date BETWEEN $1::date AND $2::date), 0) AS hours,
            COALESCE(SUM(a.hours) FILTER (WHERE a.status = 'Verified' AND a.date < $1::date), 0) AS previous_hours,
            COUNT(*) FILTER (WHERE a.date BETWEEN $1::date AND $2::date) AS logs,
            COUNT(*) FILTER (WHERE a.date < $1::date) AS previous_logs,
            COUNT(*) FILTER (WHERE a.date BETWEEN $1::date AND $2::date AND a.status = 'Verified') AS verified,
            COUNT(*) FILTER (WHERE a.date BETWEEN $1::date AND $2::date AND a.status = 'Pending') AS pending,
            COUNT(*) FILTER (WHERE a.date BETWEEN $1::date AND $2::date AND a.status IN ('Rejected', 'Flagged')) AS rejected,
            COUNT(DISTINCT a.student_id) FILTER (WHERE a.date BETWEEN $1::date AND $2::date) AS students_logged,
            COUNT(*) FILTER (WHERE a.date BETWEEN $1::date AND $2::date AND a.capture_method = 'liveness') AS camera_checked,
            COUNT(*) FILTER (WHERE a.date BETWEEN $1::date AND $2::date AND a.capture_method = 'supervisor') AS by_supervisor,
            COUNT(*) FILTER (WHERE a.date BETWEEN $1::date AND $2::date AND a.capture_method IS NULL) AS unchecked
          FROM attendance a
          JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
          WHERE a.date >= $1::date - $3::int AND a.date <= $2::date
          `,
            [range.from, range.to, days]
          ),
          scope.query(
            `
          WITH ${studentProgressCte(scope.sql)}
          SELECT
            COUNT(*) AS students,
            COALESCE(AVG(percent), 0) AS average,
            COALESCE(SUM(hours), 0) AS hours,
            COUNT(*) FILTER (WHERE percent <= 0) AS not_started,
            COUNT(*) FILTER (WHERE percent > 0 AND percent < 25) AS under_25,
            COUNT(*) FILTER (WHERE percent >= 25 AND percent < 50) AS under_50,
            COUNT(*) FILTER (WHERE percent >= 50 AND percent < 75) AS under_75,
            COUNT(*) FILTER (WHERE percent >= 75 AND percent < 100) AS under_100,
            COUNT(*) FILTER (WHERE percent >= 100) AS completed
          FROM progress
          `
          ),
          scope.query(
            `
          WITH ${studentProgressCte(scope.sql)}
          SELECT
            company,
            COUNT(*) AS students,
            COALESCE(SUM(hours), 0) AS hours,
            COALESCE(AVG(percent), 0) AS average
          FROM progress
          GROUP BY company
          ORDER BY COUNT(*) DESC, company ASC NULLS LAST
          `
          ),
          // What students said about the company they trained at.
          scope.query(
            `
          SELECT
            LOWER(TRIM(s.company)) AS company_key,
            COUNT(*) AS ratings,
            ROUND(AVG(e.rating)::numeric, 2) AS average_rating
          FROM evaluations e
          JOIN students s ON s.student_id = e.student_id
          WHERE e.evaluator_type = 'student' AND NULLIF(TRIM(s.company), '') IS NOT NULL${scope.sql}
          GROUP BY LOWER(TRIM(s.company))
          `
          ),
          scope.query(
            `
          SELECT LOWER(TRIM(company_name)) AS company_key, COUNT(*) AS complaints
          FROM complaints
          WHERE NULLIF(TRIM(company_name), '') IS NOT NULL${scope.ofStudent("student_id")}
          GROUP BY LOWER(TRIM(company_name))
          `
          ),
          scope.query(
            `
          SELECT
            category,
            COUNT(*) AS count,
            COUNT(*) FILTER (WHERE status NOT IN ('Resolved', 'Dismissed')) AS open
          FROM complaints
          WHERE TRUE${scope.ofStudent("student_id")}
          GROUP BY category
          ORDER BY COUNT(*) DESC, category ASC
          `
          ),
          scope.query(
            `
          SELECT
            t.status,
            COUNT(*) AS count,
            COUNT(*) FILTER (
              WHERE t.status IN ('Pending', 'In Progress') AND t.due_date < CURRENT_DATE
            ) AS overdue
          FROM tasks t
          JOIN students s ON s.student_id = t.student_id AND s.is_active = TRUE${scope.sql}
          GROUP BY t.status
          `
          ),
          scope.query(
            `
          SELECT
            e.evaluator_type,
            e.category,
            COUNT(*) AS count,
            ROUND(AVG(e.rating)::numeric, 2) AS average_rating
          FROM evaluations e
          WHERE TRUE${scope.ofStudent("e.student_id")}
          GROUP BY e.evaluator_type, e.category
          ORDER BY e.evaluator_type, e.category
          `
          ),
        ]);

        const ratingByCompany = new Map(
          companyRatings.rows.map((row) => [String(row.company_key), row])
        );
        const complaintsByCompany = new Map(
          companyComplaints.rows.map((row) => [String(row.company_key), Number(row.complaints)])
        );
        const companyRows = companies.rows.map((row) => {
          const key = row.company ? String(row.company).trim().toLowerCase() : "";
          const rating = ratingByCompany.get(key);
          return {
            company: row.company as string | null,
            students: Number(row.students),
            hours: Number(row.hours),
            averageCompletion: Math.round(Number(row.average)),
            ratings: rating ? Number(rating.ratings) : 0,
            averageRating: rating ? Number(rating.average_rating) : null,
            complaints: complaintsByCompany.get(key) ?? 0,
          };
        });

        // The four task stages, always all four and always in working order.
        const taskCounts = new Map(taskFunnel.rows.map((row) => [String(row.status), row]));
        const taskStages = ["Pending", "In Progress", "Submitted", "Reviewed"].map((status) => ({
          status,
          count: Number(taskCounts.get(status)?.count ?? 0),
          overdue: Number(taskCounts.get(status)?.overdue ?? 0),
        }));

        const totals = period.rows[0];
        const spread = progress.rows[0];

        return res.json({
          days,
          from: range.from,
          to: range.to,
          group: range.group,
          // The chart's columns. attendanceTrend below stays day by day.
          trend: grouped.rows.map((row) => ({
            start: row.start,
            end: row.end,
            logs: Number(row.logs),
            hours: Number(row.hours),
            students: Number(row.students),
          })),
          attendanceTrend: trend.rows.map((row) => ({
            day: row.day,
            logs: Number(row.logs),
            hours: Number(row.hours),
            students: Number(row.students),
          })),
          period: {
            hours: Number(totals.hours),
            previousHours: Number(totals.previous_hours),
            logs: Number(totals.logs),
            previousLogs: Number(totals.previous_logs),
            verified: Number(totals.verified),
            pending: Number(totals.pending),
            rejected: Number(totals.rejected),
            studentsLogged: Number(totals.students_logged),
            capture: {
              cameraChecked: Number(totals.camera_checked),
              bySupervisor: Number(totals.by_supervisor),
              unchecked: Number(totals.unchecked),
            },
          },
          progress: {
            students: Number(spread.students),
            averageCompletion: Math.round(Number(spread.average)),
            hours: Number(spread.hours),
            bands: [
              { label: "Not started", count: Number(spread.not_started) },
              { label: "Under 25%", count: Number(spread.under_25) },
              { label: "25 to 49%", count: Number(spread.under_50) },
              { label: "50 to 74%", count: Number(spread.under_75) },
              { label: "75 to 99%", count: Number(spread.under_100) },
              { label: "Completed", count: Number(spread.completed) },
            ],
          },
          companies: companyRows,
          // Kept for the exports and older clients: companies that have a name.
          studentsByCompany: companyRows
            .filter((row) => row.company)
            .map((row) => ({ company: row.company, student_count: String(row.students) })),
          complaintsByCategory: complaintsByCategory.rows.map((row) => ({
            category: row.category,
            count: Number(row.count),
            open: Number(row.open),
          })),
          taskFunnel: taskStages,
          evaluationSummary: evaluationSummary.rows.map((r) => ({
            evaluatorType: r.evaluator_type === "teacher" ? "coordinator" : r.evaluator_type,
            category: r.category,
            count: Number(r.count),
            averageRating: Number(r.average_rating),
          })),
        });
      } catch (error) {
        console.error("COORDINATOR ANALYTICS ERROR:", error);
        return res.status(500).json({
          message: "Failed to load analytics.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );
}
