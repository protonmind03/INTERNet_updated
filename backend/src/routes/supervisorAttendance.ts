/*
| The supervisor's side of attendance: the interns' logs, in-person time-ins, what is waiting, time corrections, approve and reject.
|
| G-4: cut out of server.ts unchanged. server.ts calls registerSupervisorAttendanceRoutes at
| the same point in its route order as before.
*/
import type { Express } from "express";
import type { ServerDeps, AuthedRequest } from "../server";
import { ATTENDANCE_COLUMNS, DAY_RULE_COLUMNS, MAX_SHIFT_HOURS } from "../services/attendanceColumns";
import { autoCountOnSql, cleanLogSql } from "../services/autoCount";
import { hoursSql } from "../services/creditedHours";
import { judgeTimeIn, loadDayPlan, loadDayRuleSettings, lunchLateMinutes } from "../services/dayRules";
import { coordinatorReviews } from "../services/deliverables";
import { deploymentBlock } from "../services/deploymentClearance";
import { sameId, sqlSameId } from "../services/ids";
import { syncLivenessStrict } from "../services/liveness";
import { removeMissedRedoAbsence } from "../services/photoRedo";
import { phMoment, phToday } from "../services/phTime";
import { deletePrivateFile, savePrivateFile } from "../services/privateFileStore";
import { released } from "../services/taskRelease";
import { staleDecision } from "../services/versions";

export function registerSupervisorAttendanceRoutes(app: Express, deps: Pick<ServerDeps, "createNotification" | "listQuery" | "notifyCoordinators" | "pool" | "requireRole" | "syncCompletion" | "upload">): void {
  const { createNotification, listQuery, notifyCoordinators, pool, requireRole, syncCompletion, upload } = deps;

  /*
  |--------------------------------------------------------------------------
  | GET SUPERVISOR'S INTERNS' ATTENDANCE
  |--------------------------------------------------------------------------
  */

  app.get(
    "/api/supervisor/attendance/:supervisorId",
    requireRole("supervisor"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const {
          supervisorId,
        } = req.params;

        if (!auth || !sameId(auth.id, supervisorId)) {
          return res.status(403).json({
            message: "You can only view attendance for your own interns.",
          });
        }

        if (!supervisorId) {
          return res.status(400).json({
            message:
              "Supervisor ID is required.",
          });
        }

        /*
        |--------------------------------------------------------------------------
        | GET SUPERVISOR
        |--------------------------------------------------------------------------
        */

        const supervisorResult =
          await pool.query(
            `
          SELECT
            supervisor_id,
            name,
            company,
            supervisor_department_name(supervisors) AS department
          FROM supervisors
          WHERE supervisor_id = $1
          LIMIT 1
          `,
            [supervisorId]
          );

        if (
          supervisorResult.rows.length === 0
        ) {
          return res.status(404).json({
            message:
              "Supervisor not found.",
          });
        }

        const supervisor =
          supervisorResult.rows[0];

        /*
        |--------------------------------------------------------------------------
        | GET ATTENDANCE
        |--------------------------------------------------------------------------
        */

        const result =
          await listQuery(req, { order: "date DESC, id DESC", search: ["student_name", "student_id"], status: "status", date: "date" },
            `
          SELECT
            a.id,
            a.student_id,

            s.name AS student_name,
            s.email AS student_email,
            s.program,
            s.company,

            TO_CHAR(
              a.date,
              'YYYY-MM-DD'
            ) AS date,

            a.time_in,
            a.break_time,
            a.break_end_time,
            a.time_out,
            a.hours,
            a.note,
            a.status,
            a.image_url,
            a.review_notes,
            a.verified_by,
            a.verified_at,
            a.correction_note,
            a.corrected_at,
            a.capture_method,
            a.recorded_offline,
            -- PSU redesign: "12 min late" on the Review cards (Iteration 18's day rules).
            a.late_minutes,
            a.geo_status,
            a.geo_distance_m,
            a.geo_source,
            a.geo_needs_review,
            -- Phase 2.7: why a time-in came without a photo.
            a.no_photo_reason,
            -- Iteration 22: how each later step was made (passkey, not confirmed).
            a.step_verifications,
            (a.offline_time_in_request IS NOT NULL) AS offline_time_in,
            a.clock_skew_seconds,
            a.offline_attestation,
            a.rejection_scope,
            a.photo_rejection_reason,
            a.version,
            a.photo_redo_status,
            a.photo_redo_due_at,
            a.rejected_photo_path,
            (SELECT COUNT(*)::int FROM attachments px WHERE px.owner_type = 'attendance' AND px.owner_id = a.id AND px.removed_at IS NULL) AS pictures,
            a.accomplishments,
            a.time_corrected_at,
            a.time_correction_reason,
            a.liveness_checks,
            a.capture_reason,
            -- 2026-10-27: a clean pending day counts on its own after this day; one counted so is marked.
            ${autoCountOnSql("a", "s.liveness_strict", MAX_SHIFT_HOURS)} AS auto_count_on,
            a.auto_counted,
            a.verifier_role,
            (SELECT COALESCE(JSON_AGG(JSON_BUILD_OBJECT('id', wt.id, 'title', wt.title) ORDER BY wt.id), '[]'::json)
               FROM attendance_tasks wx JOIN tasks wt ON wt.id = wx.task_id
              WHERE wx.attendance_id = a.id) AS tasks

          FROM attendance a

          INNER JOIN students s
            ON TRIM(
              s.student_id::text
            ) =
            TRIM(
              a.student_id::text
            )

          WHERE
            TRIM(
              s.supervisor_id::text
            ) =
            TRIM(
              $1::text
            )
            AND s.is_active = TRUE

          ORDER BY
            a.date DESC,
            a.id DESC
          `,
            [supervisor.supervisor_id]
          );

        return res.json({
          attendance:
            result.rows,
          ...result.page,
        });
      } catch (error) {
        console.error(
          "GET SUPERVISOR ATTENDANCE ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to get intern attendance.",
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
  | SUPERVISOR RECORDS A TIME-IN IN PERSON
  |--------------------------------------------------------------------------
  |
  | The way through when the camera check cannot run on an intern's device
  | (no camera, a fault, a check that keeps failing). The supervisor takes
  | the photo themselves, so no camera check is asked of them, and the log
  | is theirs to vouch for: it is verified automatically once the intern
  | times out.
  |
  */

  app.post(
    "/api/supervisor/attendance/record",
    requireRole("supervisor"),
    upload.single("image"),
    async (req, res) => {
      let uploadedFileName: string | undefined;
      try {
        const auth = (req as AuthedRequest).auth;
        const studentId =
          typeof req.body?.student_id === "string" ? req.body.student_id.trim() : "";
        const reason =
          typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 300) : "";
        const note =
          typeof req.body?.note === "string" && req.body.note.trim() !== ""
            ? req.body.note.trim().slice(0, 500)
            : null;

        if (!studentId) {
          return res.status(400).json({ message: "Choose the intern to record." });
        }
        if (reason.length < 3) {
          return res.status(400).json({
            message: "Say why the intern could not use the camera check.",
          });
        }
        if (!req.file) {
          return res.status(400).json({
            message: "A photo of the intern is required to record their time-in.",
          });
        }
        if (!["image/jpeg", "image/jpg", "image/png"].includes(req.file.mimetype)) {
          return res.status(400).json({
            message: "The photo must be a JPG or PNG image.",
          });
        }

        const intern = await pool.query<{ name: string }>(
          `
        SELECT name FROM students
        WHERE student_id = $1 AND supervisor_id = $2 AND is_active = TRUE
        `,
          [studentId, auth?.id]
        );
        if (intern.rows.length === 0) {
          return res.status(403).json({
            message: "You can only record attendance for interns assigned to you.",
          });
        }
        // Phase 1.2: an intern not cleared for deployment is not recorded either.
        // The supervisor is not told what is missing: most of it is restricted
        // health and clearance items (migration 078), which they never see.
        if (await deploymentBlock(pool, studentId)) {
          return res.status(403).json({
            code: "NOT_CLEARED",
            message: `${intern.rows[0].name} is not cleared for deployment yet. The OJT coordinator clears them.`,
          });
        }

        const existing = await pool.query(
          `SELECT 1 FROM attendance WHERE student_id = $1 AND date = CURRENT_DATE`,
          [studentId]
        );
        if (existing.rows.length > 0) {
          return res.status(409).json({
            message: `${intern.rows[0].name} already has an attendance log for today.`,
          });
        }

        // The day's rules apply (services/dayRules.ts): hours count from the
        // start, and late is marked. The supervisor is there in person, so a
        // time-in before the window opens is not refused; it counts from the start.
        const recordedAt = new Date();
        const recordRules = await loadDayRuleSettings(pool);
        const recordPlan = await loadDayPlan(pool, studentId, phToday(recordedAt), recordRules);
        const recordVerdict = judgeTimeIn(recordPlan, recordedAt, recordRules);
        const credited = recordVerdict.ok
          ? recordVerdict
          : judgeTimeIn(recordPlan, new Date(Date.parse(recordVerdict.opensAt)), recordRules, recordedAt);
        if (!credited.ok) throw new Error("The day's rules refused the window's own opening.");

        uploadedFileName = await savePrivateFile(req.file);

        const result = await pool.query(
          `
        INSERT INTO attendance
          (student_id, date, time_in, note, status, image_url,
           capture_method, recorded_by, capture_reason,
           session, credited_from, late_minutes, scheduled_start, credited_until)
        VALUES
          ($1, $6::date, $7::timestamptz, $2, 'Pending', $3, 'supervisor', $4, $5,
           $8, $9::timestamptz, $10, $11::time, $12::timestamptz)
        RETURNING ${ATTENDANCE_COLUMNS}, ${DAY_RULE_COLUMNS}
        `,
          [
            studentId, note, `/uploads/${uploadedFileName}`, auth?.id, reason,
            recordPlan.date, recordedAt, credited.session, credited.creditedFrom, credited.lateMinutes, credited.scheduledStart,
            credited.creditedUntil,
          ]
        );

        try {
          await createNotification({
            studentId,
            entity: { type: "attendance", id: result.rows[0]?.id },
            title: "Time-in recorded by your supervisor",
            message: `Your supervisor recorded your time-in for ${result.rows[0].date}. Remember to time out when you finish; the day is verified automatically.`,
            type: "attendance",
          });
        } catch (notifyError) {
          console.error("SUPERVISOR TIME-IN NOTIFICATION ERROR:", notifyError);
        }

        return res.status(201).json({
          message: `Time-in recorded for ${intern.rows[0].name}.`,
          attendance: result.rows[0],
        });
      } catch (error) {
        if (uploadedFileName) {
          await deletePrivateFile(uploadedFileName).catch((cleanupError) => {
            console.error("FAILED TO REMOVE UNRECORDED ATTENDANCE PHOTO:", cleanupError);
          });
        }
        if ((error as { code?: string })?.code === "23505") {
          return res.status(409).json({
            message: "This intern already has an attendance log for today.",
          });
        }
        console.error("SUPERVISOR RECORD TIME-IN ERROR:", error);
        return res.status(500).json({
          message: "Failed to record the time-in.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | HOW MUCH IS WAITING ON A SUPERVISOR
  |--------------------------------------------------------------------------
  |
  | One number for the badge beside "Review", counted the same way the queue
  | is built, so every page does not have to download five lists to show it.
  |
  */

  // scope: own interns only: the mine CTE is sqlSameId(supervisor_id, $1), bound to the signed-in supervisor's id (homes.test.cjs).
  app.get(
    "/api/supervisor/review-count",
    requireRole("supervisor"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        // Each kind separately too, for the side menu's Review entries.
        const result = await pool.query<{ time_ins: string; counting: string; tasks: string; documents: string; absences: string; reports: string }>(
          `
        WITH mine AS (
          SELECT TRIM(student_id::text) AS student_id FROM students
          WHERE ${sqlSameId("supervisor_id", "$1")} AND is_active = TRUE
        )
        SELECT
          (SELECT COUNT(*) FROM attendance a
            WHERE TRIM(a.student_id::text) IN (SELECT student_id FROM mine)
              AND a.status = 'Pending'
              -- A time-in the supervisor recorded in person needs no review.
              AND NOT (a.capture_method IS NOT DISTINCT FROM 'supervisor' AND a.time_out IS NULL)
              -- Nor a clean day, which counts on its own (services/autoCount.ts).
              AND NOT ${cleanLogSql("a", "(SELECT st.liveness_strict FROM students st WHERE st.student_id = a.student_id)", MAX_SHIFT_HOURS)}) AS time_ins,
          (SELECT COUNT(*) FROM attendance a
            WHERE TRIM(a.student_id::text) IN (SELECT student_id FROM mine)
              AND ${cleanLogSql("a", "(SELECT st.liveness_strict FROM students st WHERE st.student_id = a.student_id)", MAX_SHIFT_HOURS)}) AS counting,
          (SELECT COUNT(*) FROM tasks t
              WHERE TRIM(t.student_id::text) IN (SELECT student_id FROM mine) AND t.status = 'Submitted') AS tasks,
          (SELECT COUNT(*) FROM documents d
              WHERE TRIM(d.student_id::text) IN (SELECT student_id FROM mine) AND d.status = 'Pending'
                -- Only what the supervisor can review: not the coordinator's, never a restricted one.
                AND NOT ${coordinatorReviews("d")}) AS documents,
          (SELECT COUNT(*) FROM absences b
              WHERE TRIM(b.student_id::text) IN (SELECT student_id FROM mine) AND b.status = 'Pending') AS absences,
          (SELECT COUNT(*) FROM journals j
              WHERE TRIM(j.student_id::text) IN (SELECT student_id FROM mine) AND j.status = 'Submitted') AS reports
        `,
          [auth?.id]
        );
        const row = result.rows[0];
        const byKind = {
          time_ins: Number(row?.time_ins) || 0,
          tasks: Number(row?.tasks) || 0,
          documents: Number(row?.documents) || 0,
          absences: Number(row?.absences) || 0,
          reports: Number(row?.reports) || 0,
        };
        const waiting = Object.values(byKind).reduce((sum, count) => sum + count, 0);
        // Clean days that will count on their own: not waiting, said for information.
        return res.json({ waiting, by_kind: byKind, counting_on_their_own: Number(row?.counting) || 0 });
      } catch (error) {
        console.error("SUPERVISOR REVIEW COUNT ERROR:", error);
        return res.status(500).json({ message: "Failed to count what is waiting." });
      }
    }
  );

  app.get(
    "/api/supervisor/dashboard/:supervisorId",
    requireRole("supervisor"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const { supervisorId } = req.params;
        if (!auth || !sameId(auth.id, supervisorId)) {
          return res.status(403).json({
            message: "You can only view your own dashboard.",
          });
        }
        const supervisorResult = await pool.query(
          `SELECT supervisor_id FROM supervisors WHERE supervisor_id = $1`,
          [supervisorId]
        );

        if (supervisorResult.rows.length === 0) {
          return res.status(404).json({ message: "Supervisor not found." });
        }

        const [
          internsResult,
          pendingAttendanceCountResult,
          pendingLogsResult,
          activeTasksResult,
          deadlinesResult,
          evaluationsResult,
        ] =
          await Promise.all([
            pool.query(
              `
            SELECT
              s.student_id,
              s.name,
              s.program,
              s.required_hours AS "hoursRequired",
              COALESCE((
                SELECT SUM(a.hours)
                FROM attendance a
                WHERE a.student_id::text = s.student_id::text
                  AND a.status = 'Verified'
              ), 0) AS "hoursLogged",
              (
                SELECT COUNT(*)
                FROM tasks t
                WHERE t.student_id::text = s.student_id::text
                  AND t.status IN ('Pending', 'In Progress', 'Submitted')
                  AND ${released("t.")}
              ) AS "activeTasks"
            FROM students s
            WHERE s.supervisor_id::text = $1::text
            ORDER BY s.name
            `,
              [supervisorId]
            ),
            pool.query(
              `
            SELECT COUNT(*) AS count
            FROM attendance a
            INNER JOIN students s ON s.student_id::text = a.student_id::text
            WHERE s.supervisor_id::text = $1::text
              AND a.status = 'Pending'
            `,
              [supervisorId]
            ),
            pool.query(
              `
            SELECT
              a.id,
              a.student_id,
              s.name AS student_name,
              TO_CHAR(a.date, 'YYYY-MM-DD') AS date,
              a.time_in,
              a.time_out,
              a.hours
            FROM attendance a
            INNER JOIN students s ON s.student_id::text = a.student_id::text
            WHERE s.supervisor_id::text = $1::text
              AND a.status = 'Pending'
            ORDER BY a.date ASC, a.id ASC
            LIMIT 20
            `,
              [supervisorId]
            ),
            pool.query(
              `
            SELECT COUNT(*) AS count
            FROM tasks t
            INNER JOIN students s ON s.student_id::text = t.student_id::text
            WHERE s.supervisor_id::text = $1::text
              AND t.status IN ('Pending', 'In Progress', 'Submitted')
              AND ${released("t.")}
            `,
              [supervisorId]
            ),
            pool.query(
              `
            SELECT t.id, t.title, t.description, t.due_date
            FROM tasks t
            INNER JOIN students s ON s.student_id::text = t.student_id::text
            WHERE s.supervisor_id::text = $1::text
              AND t.status IN ('Pending', 'In Progress', 'Submitted')
              AND ${released("t.")}
              AND t.due_date >= CURRENT_DATE
            ORDER BY t.due_date ASC
            LIMIT 10
            `,
              [supervisorId]
            ),
            pool.query(
              `
            SELECT COUNT(*) AS count
            FROM students s
            WHERE s.supervisor_id::text = $1::text
              AND NOT EXISTS (
                SELECT 1
                FROM evaluations e
                WHERE e.student_id::text = s.student_id::text
                  AND e.evaluator_type = 'supervisor'
                  AND e.evaluator_id::text = $1::text
              )
            `,
              [supervisorId]
            ),
          ]);

        const interns = internsResult.rows.map((intern) => ({
          ...intern,
          hoursLogged: Number(intern.hoursLogged),
          hoursRequired: Number(intern.hoursRequired),
          activeTasks: Number(intern.activeTasks),
        }));

        return res.json({
          totalInterns: interns.length,
          pendingAttendance: Number(
            pendingAttendanceCountResult.rows[0].count
          ),
          activeTasks: Number(activeTasksResult.rows[0].count),
          pendingEvaluations: Number(evaluationsResult.rows[0].count),
          interns,
          pendingLogs: pendingLogsResult.rows,
          deadlines: deadlinesResult.rows,
        });
      } catch (error) {
        console.error("GET SUPERVISOR DASHBOARD ERROR:", error);
        return res.status(500).json({
          message: "Failed to load supervisor dashboard.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | TIME CORRECTION (supervisor)
  |--------------------------------------------------------------------------
  |
  | A supervisor who knows a recorded time is wrong (the intern timed in
  | late on the phone, forgot a break, left earlier than logged) can set the
  | times on one of their own interns' logs, with a reason. The hours are
  | worked out again, the intern is told, and the times before and after go
  | into the audit log. The log's status does not change.
  |
  | A rejected log the coordinator has already acknowledged is closed to
  | this: it has been dealt with at the university's end.
  |
  */

  const CLOCK_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

  /** "8:00 AM" from "08:00"; "none" when there is no time. */
  function clock12(value: string | null | undefined): string {
    if (!value) return "none";
    const [hours, minutes] = value.split(":").map(Number);
    return `${hours % 12 === 0 ? 12 : hours % 12}:${String(minutes).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}`;
  }

  /** "time in 8:00 AM → 8:15 AM; time out 5:00 PM → 4:45 PM": only what changed. */
  function correctionText(
    before: Record<"time_in" | "break_time" | "break_end_time" | "time_out", string | null | undefined>,
    after: Record<"time_in" | "break_time" | "break_end_time" | "time_out", string | null | undefined>
  ): string {
    const names = { time_in: "time in", break_time: "lunch break", break_end_time: "end break", time_out: "time out" } as const;
    return (Object.keys(names) as Array<keyof typeof names>)
      .filter((key) => before[key] !== after[key])
      .map((key) => `${names[key]} ${clock12(before[key])} → ${clock12(after[key])}`)
      .join("; ");
  }

  app.patch(
    "/api/attendance/:id/times",
    requireRole("supervisor"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const { id } = req.params;
        if (!/^\d{1,15}$/.test(String(id))) {
          return res.status(404).json({ message: "Attendance record not found." });
        }
        const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
        const reason = typeof body.reason === "string" ? body.reason.trim() : "";

        // Each time is "HH:MM" on the log's own date. A break is optional.
        const clock = (key: string): string | null | undefined => {
          const value = body[key];
          if (value === null || value === undefined || value === "") return null;
          return typeof value === "string" && CLOCK_PATTERN.test(value) ? value : undefined;
        };
        const timeIn = clock("time_in");
        const breakStart = clock("break_time");
        const breakEnd = clock("break_end_time");
        const timeOut = clock("time_out");
        if ([timeIn, breakStart, breakEnd, timeOut].includes(undefined)) {
          return res.status(400).json({ message: "Write each time as HH:MM, for example 08:30." });
        }
        if (!timeIn) {
          return res.status(400).json({ message: "A log needs a time-in." });
        }
        if ((breakStart === null) !== (breakEnd === null) && timeOut !== null) {
          return res.status(400).json({
            message: "Give both \"Lunch break\" and \"End break\", or leave both empty.",
          });
        }
        if (breakEnd !== null && breakStart === null) {
          return res.status(400).json({ message: "\"End break\" needs a \"Lunch break\" before it." });
        }
        const order = [timeIn, breakStart, breakEnd, timeOut].filter((value): value is string => Boolean(value));
        for (let index = 1; index < order.length; index += 1) {
          if (order[index] <= order[index - 1]) {
            return res.status(400).json({
              message: "The times must be in order: time in, lunch break, end break, time out.",
            });
          }
        }
        if (reason.length < 5 || reason.length > 500) {
          return res.status(400).json({
            message: "Say why the times are being corrected (5 to 500 characters). The intern will see it.",
          });
        }

        const current = await pool.query<{
          student_id: string;
          date: string;
          status: string;
          flag_acknowledged_at: string | null;
          is_today: boolean;
          now_clock: string;
          time_in: string | null;
          break_time: string | null;
          break_end_time: string | null;
          time_out: string | null;
          hours: string | null;
        }>(
          `
        SELECT a.student_id, TO_CHAR(a.date, 'YYYY-MM-DD') AS date, a.status,
               a.flag_acknowledged_at, (a.date = CURRENT_DATE) AS is_today,
               TO_CHAR(NOW(), 'HH24:MI') AS now_clock,
               TO_CHAR(a.time_in, 'HH24:MI') AS time_in,
               TO_CHAR(a.break_time, 'HH24:MI') AS break_time,
               TO_CHAR(a.break_end_time, 'HH24:MI') AS break_end_time,
               TO_CHAR(a.time_out, 'HH24:MI') AS time_out,
               a.hours
        FROM attendance a
        JOIN students s ON s.student_id = a.student_id
        WHERE a.id = $1 AND s.supervisor_id = $2
        `,
          [id, auth?.id]
        );
        const log = current.rows[0];
        if (!log) {
          return res.status(404).json({ message: "Attendance record not found." });
        }
        if (log.flag_acknowledged_at) {
          return res.status(409).json({
            message: "The OJT coordinator has already acknowledged this rejected log, so its times can no longer be changed.",
          });
        }
        // On today's log, nothing may be later than now.
        if (log.is_today && order[order.length - 1] > log.now_clock) {
          return res.status(400).json({ message: "A time cannot be in the future." });
        }
        const before = {
          time_in: log.time_in,
          break_time: log.break_time,
          break_end_time: log.break_end_time,
          time_out: log.time_out,
          hours: log.hours === null ? null : Number(log.hours),
        };
        if (
          before.time_in === timeIn &&
          before.break_time === breakStart &&
          before.break_end_time === breakEnd &&
          before.time_out === timeOut
        ) {
          return res.status(400).json({ message: "Those are the times already on the log." });
        }

        // The day's rules follow the corrected times (services/dayRules.ts): on a
        // log they applied to, hours count from the later of the time-in and the
        // start it was measured against, and late is measured again.
        const correctionRules = await loadDayRuleSettings(pool);
        const correctionPlan = await loadDayPlan(pool, log.student_id, log.date, correctionRules);
        const correctedLunchLate = breakEnd ? lunchLateMinutes(correctionPlan, phMoment(log.date, breakEnd), correctionRules) : null;

        const result = await pool.query(
          `
        UPDATE attendance a
        SET time_in = a.date + $2::time,
            break_time = a.date + $3::time,
            break_end_time = a.date + $4::time,
            time_out = a.date + $5::time,
            credited_from = CASE
              WHEN a.session IS NULL THEN NULL
              ELSE a.date + GREATEST($2::time, COALESCE(a.scheduled_start, $2::time))
            END,
            late_minutes = CASE
              WHEN a.session IS NULL OR a.scheduled_start IS NULL THEN a.late_minutes
              WHEN $2::time > a.scheduled_start + make_interval(mins => $9::int)
                THEN FLOOR(EXTRACT(EPOCH FROM ($2::time - a.scheduled_start)) / 60)::int
              ELSE 0
            END,
            lunch_late_minutes = CASE WHEN a.session IS NULL THEN a.lunch_late_minutes ELSE $10::int END,
            -- Rendered hours exclude the break; an open log has none yet.
            hours = CASE WHEN $5::time IS NULL THEN NULL ELSE ${hoursSql({
              alias: "a",
              start: "(a.date + CASE WHEN a.session IS NULL THEN $2::time ELSE GREATEST($2::time, COALESCE(a.scheduled_start, $2::time)) END)",
              end: "(a.date + $5::time)",
              breakStart: "(a.date + $3::time)",
              breakEnd: "(a.date + $4::time)",
            })} END,
            time_corrected_at = NOW(),
            time_corrected_by = $6,
            time_correction_reason = $7,
            -- What it was, so an appeal can put it back.
            times_before_correction = $8::jsonb
        WHERE a.id = $1 AND a.flag_acknowledged_at IS NULL
        RETURNING a.id, a.student_id, TO_CHAR(a.date, 'YYYY-MM-DD') AS date,
                  a.time_in, a.break_time, a.break_end_time, a.time_out, a.hours, a.status,
                  a.time_corrected_at, a.time_correction_reason
        `,
          [id, timeIn, breakStart, breakEnd, timeOut, auth?.id, reason, JSON.stringify(before), correctionRules.lateGraceMin, correctedLunchLate]
        );
        if (result.rows.length === 0) {
          return res.status(409).json({
            message: "The OJT coordinator has already acknowledged this rejected log, so its times can no longer be changed.",
          });
        }
        const attendance = result.rows[0];
        const after = {
          time_in: timeIn,
          break_time: breakStart,
          break_end_time: breakEnd,
          time_out: timeOut,
          hours: attendance.hours === null ? null : Number(attendance.hours),
        };

        // A verified log's hours count toward the requirement.
        await syncCompletion(String(attendance.student_id));
        try {
          await createNotification({
            studentId: String(attendance.student_id),
            entity: { type: "attendance", id: attendance.id },
            title: "Attendance times corrected",
            message: `Your supervisor corrected the times on your log for ${attendance.date}: ${correctionText(before, after)}. Reason: ${reason} If you disagree, you can appeal to the OJT coordinator within 7 days.`,
            type: "attendance",
          });
        } catch (error) {
          console.error("TIME CORRECTION NOTIFICATION ERROR:", error);
        }

        return res.json({
          message: "Times corrected. The intern has been told.",
          attendance,
          before,
          after,
        });
      } catch (error) {
        console.error("TIME CORRECTION ERROR:", error);
        return res.status(500).json({ message: "Failed to correct the times." });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | APPROVE / REJECT ATTENDANCE
  |--------------------------------------------------------------------------
  */

  app.patch(
    "/api/attendance/:id/status",
    requireRole(["supervisor", "coordinator"]),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const {
          id,
        } = req.params;

        const {
          status,
          reason,
        } = req.body;

        if (!/^\d{1,15}$/.test(String(id))) {
          return res.status(404).json({ message: "Attendance record not found." });
        }
        // Iteration 12: decided by someone else since it was opened? Say so, with how it is now.
        const stale = await staleDecision(pool, "attendance", String(id), req.body, auth!);
        if (stale) return res.status(409).json(stale);

        // The status the reviewer was looking at. When it is sent, the decision
        // is saved only if the log is still in that state, so two reviewers
        // cannot silently overwrite each other.
        const expectedStatus =
          typeof req.body?.expected_status === "string" && req.body.expected_status.trim() !== ""
            ? req.body.expected_status.trim()
            : null;

        // "Pending" reopens a log: it undoes a decision made by mistake and
        // puts the log back in the review queue.
        if (
          status !== "Verified" &&
          status !== "Rejected" &&
          status !== "Pending"
        ) {
          return res.status(400).json({
            message:
              "Status must be Verified, Rejected, or Pending.",
          });
        }

        const cleanReason =
          typeof reason === "string" &&
          reason.trim() !== ""
            ? reason.trim()
            : null;

        if (status === "Rejected" && !cleanReason) {
          return res.status(400).json({
            message: "A reason is required when rejecting an attendance log.",
          });
        }

        // A log with no time-out has no rendered hours yet, so it cannot be
        // confirmed. Rejecting an unfinished log is still allowed.
        if (status === "Verified") {
          const log = await pool.query<{ time_out: Date | null; hours: string | null; offline_time_in: boolean; attested: boolean }>(
            `
          SELECT a.time_out, a.hours, (a.offline_time_in_request IS NOT NULL) AS offline_time_in,
                 (a.offline_attestation IS NOT NULL) AS attested
          FROM attendance a
          JOIN students s ON s.student_id = a.student_id
          WHERE a.id = $1
          AND ($2 = 'coordinator' OR s.supervisor_id = $3)
          `,
            [id, auth?.role, auth?.id]
          );
          if (log.rows.length > 0 && !log.rows[0].time_out) {
            return res.status(409).json({
              message:
                "This log has no time-out yet. It can be verified after the student times out.",
            });
          }
          // A time-in recorded with no connection has its time from the phone,
          // and has no photo or camera check unless it was attested. Whoever
          // verifies it says they know that, one log at a time, so it cannot be
          // swept through with a batch.
          if (log.rows.length > 0 && log.rows[0].offline_time_in && req.body?.confirm_offline_time_in !== true) {
            return res.status(409).json({
              code: "CONFIRM_OFFLINE_TIME_IN",
              message: log.rows[0].attested
                ? "This time-in was recorded with no connection, so its time comes from the phone. Open the log and confirm it by itself."
                : "This time-in was recorded with no connection, so it has no photo or camera check. Open the log and confirm it by itself.",
            });
          }
          // No single day can add more than one shift to a student's total.
          if (log.rows.length > 0 && Number(log.rows[0].hours) > MAX_SHIFT_HOURS) {
            return res.status(409).json({
              message: `This log records ${log.rows[0].hours} hours, more than the ${MAX_SHIFT_HOURS}-hour limit for one day. Reject it so the student can correct the time-out.`,
            });
          }
        }

        const result =
          await pool.query(
            `
          UPDATE attendance a

          SET
            status = $1::text,
            review_notes = $2::text,
            verified_by = CASE WHEN $1::text = 'Pending' THEN NULL ELSE $5::text END,
            verifier_role = CASE WHEN $1::text = 'Pending' THEN NULL ELSE $4::text END,
            verified_at = CASE WHEN $1::text = 'Pending' THEN NULL ELSE NOW() END,
            flag_acknowledged_at = NULL,
            -- A rejection here is of the whole day; withdrawing it clears that.
            rejection_scope = CASE
              WHEN $1::text = 'Rejected' THEN 'attendance'
              WHEN $1::text = 'Pending' AND a.rejection_scope = 'attendance' THEN NULL
              ELSE a.rejection_scope
            END,
            -- A decision on the day ends a photo redo still waiting.
            photo_redo_status = CASE
              WHEN $1::text <> 'Pending' AND a.photo_redo_status = 'required' THEN NULL
              ELSE a.photo_redo_status
            END

          FROM students s
          WHERE a.id = $3
          AND s.student_id = a.student_id
          AND ($4::text = 'coordinator' OR s.supervisor_id = $5::text)
          AND ($6::text IS NULL OR a.status = $6::text)

          RETURNING
            a.id,
            a.student_id,
            s.name AS student_name,
            s.supervisor_id,
            TO_CHAR(
              a.date,
              'YYYY-MM-DD'
            ) AS date,
            a.time_in,
            a.break_time,
            a.break_end_time,
            a.time_out,
            a.hours,
            a.note,
            a.status,
            a.image_url,
            a.review_notes,
            a.rejection_scope,
            a.photo_redo_status,
            a.verified_by,
            a.verifier_role,
            a.verified_at
          `,
            [
              status,
              cleanReason,
              id,
              auth?.role,
              auth?.id,
              expectedStatus,
            ]
          );

        if (
          result.rows.length === 0
        ) {
          const current = await pool.query<{ status: string }>(
            `
          SELECT a.status FROM attendance a
          JOIN students s ON s.student_id = a.student_id
          WHERE a.id = $1 AND ($2::text = 'coordinator' OR s.supervisor_id = $3::text)
          `,
            [id, auth?.role, auth?.id]
          );
          if (current.rows.length > 0) {
            return res.status(409).json({
              message: `This log changed while you had it open: it is now ${current.rows[0].status.toLowerCase()}. Check it again before deciding.`,
              currentStatus: current.rows[0].status,
            });
          }
          return res.status(404).json({
            message:
              "Attendance record not found.",
          });
        }

        // The supervisor is the usual reviewer, so a decision the coordinator
        // makes on one of their interns' logs should not come as a surprise.
        if (auth?.role === "coordinator" && result.rows[0].supervisor_id) {
          const outcome =
            status === "Pending" ? "returned to pending" : status.toLowerCase();
          await createNotification({
            supervisorId: String(result.rows[0].supervisor_id),
            entity: { type: "attendance", id: result.rows[0]?.id },
            title: "Coordinator decided an attendance log",
            message: `${result.rows[0].student_name}'s attendance for ${result.rows[0].date} was ${outcome} by the OJT coordinator.${
            cleanReason ? ` Reason: ${cleanReason}` : ""
          }`,
            type: "attendance",
          });
        }

        // A day closed as absent for a photo not retaken, verified after all
        // (the student's phone failed, say): the absence the system added goes.
        if (status === "Verified" && result.rows[0].photo_redo_status === "missed") {
          await removeMissedRedoAbsence(pool, String(result.rows[0].student_id), String(result.rows[0].date)).catch((error) =>
            console.error("MISSED REDO ABSENCE ERROR:", error)
          );
        }

        // Verified hours changed, so the student may have just completed (or
        // dropped back under) their requirement.
        await syncCompletion(String(result.rows[0].student_id));
        // A rejected photo puts the student's next time-ins on the strict camera
        // check; a verification, or a decision withdrawn, can take it off.
        await syncLivenessStrict(pool, String(result.rows[0].student_id)).catch((error) =>
          console.error("LIVENESS LEVEL ERROR:", error)
        );

        if (status === "Pending") {
          await createNotification({
            studentId: result.rows[0].student_id,
            entity: { type: "attendance", id: result.rows[0]?.id },
            title: "Attendance back under review",
            message: `The decision on your attendance for ${result.rows[0].date} was withdrawn. It is waiting to be reviewed again.`,
            type: "attendance",
          });
          return res.json({
            message: "Attendance returned to pending.",
            attendance: result.rows[0],
          });
        }

        await createNotification({
          studentId: result.rows[0].student_id,
          entity: { type: "attendance", id: result.rows[0].id },
          title:
            status === "Verified"
              ? "Attendance verified"
              : "Attendance rejected",
          message:
            status === "Verified"
              ? `Your attendance for ${result.rows[0].date} was verified by your ${
                auth?.role === "coordinator" ? "OJT coordinator" : "supervisor"
              }.`
              : `Your attendance for ${result.rows[0].date} was rejected.${
                cleanReason ? ` Reason: ${cleanReason}` : ""
              } You can ask for it to be reviewed again from your Attendance page, or appeal to the OJT coordinator within 7 days.`,
          type: "attendance",
        });

        // A rejected log is a discrepancy the coordinator is expected to follow.
        if (status === "Rejected" && auth?.role === "supervisor") {
          await notifyCoordinators({ studentId: String(result.rows[0].student_id) }, {
            entity: { type: "attendance", id: result.rows[0]?.id },
            title: "Attendance log rejected",
            message: `A supervisor rejected a student's attendance for ${result.rows[0].date}.${
            cleanReason ? ` Reason: ${cleanReason}` : ""
          }`,
            type: "attendance",
          });
        }

        return res.json({
          message:
            `Attendance ${status.toLowerCase()} successfully.`,

          attendance:
            result.rows[0],
        });
      } catch (error) {
        console.error(
          "UPDATE ATTENDANCE STATUS ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to update attendance status.",
          error:
            error instanceof Error
              ? error.message
              : String(error),
        });
      }
    }
  );
}
