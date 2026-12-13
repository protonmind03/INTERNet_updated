/*
| The camera check, time-in, steps recorded offline, breaks and time-out.
|
| G-4: cut out of server.ts unchanged. server.ts calls registerTimeClockRoutes at
| the same point in its route order as before.
*/
import type { Express } from "express";
import type { ServerDeps, AuthedRequest, LivenessReport } from "../server";
import type express from "express";
import jwt from "jsonwebtoken";
import { createHash, randomUUID } from "node:crypto";
import { ACCOMPLISHMENT_MAX, ACCOMPLISHMENT_MIN, DAY_RULE_COLUMNS, MAX_SHIFT_HOURS } from "../services/attendanceColumns";
import { hoursSql } from "../services/creditedHours";
import { correctedTime, judgeLunch, judgeTimeIn, loadDayPlan, loadDayRuleSettings, lunchLateMinutes, planForApp } from "../services/dayRules";
import { deploymentBlock } from "../services/deploymentClearance";
import { judgeGeo } from "../services/geofence";
import { sameId } from "../services/ids";
import { isLivenessPrompt, type LivenessLevel, type LivenessPrompt, pickLivenessPrompts, requiredPrompts, syncLivenessStrict } from "../services/liveness";
import { markActed } from "../services/notificationKinds";
import { type LogTimes, type OfflineAction, readClockSkew, readOfflineStamp } from "../services/offlineActions";
import { type PasskeyStep, recordStepVerification, verifyStep } from "../services/passkeys";
import { phToday } from "../services/phTime";
import { consentRequired, hasCurrentConsent } from "../services/privacy";
import { deletePrivateFile, savePrivateFile } from "../services/privateFileStore";
import { released } from "../services/taskRelease";

export function registerTimeClockRoutes(app: Express, deps: Pick<ServerDeps, "JWT_SECRET" | "createNotification" | "pool" | "readLivenessReport" | "requireRole" | "syncCompletion" | "upload">): void {
  const { JWT_SECRET, createNotification, pool, readLivenessReport, requireRole, syncCompletion, upload } = deps;

  /*
  |--------------------------------------------------------------------------
  | CAMERA CHECK (LIVENESS)
  |--------------------------------------------------------------------------
  |
  | A time-in photo used to be any file the student chose. Now the app's
  | camera has to see a live face follow a few prompts before the student
  | takes the photo. The prompts are picked here, at random, and handed out
  | in a short-lived signed ticket, so a recording made earlier will not
  | match them. The time-in below is refused without a ticket and a report
  | saying every prompt in it was completed. The rules and the two levels
  | (standard, strict) are in services/liveness.ts.
  |
  | The check itself runs on the student's device, so this is a strong
  | deterrent rather than proof: the supervisor still sees the photo and
  | verifies the day.
  |
  */

  const LIVENESS_TICKET_MINUTES = 10;





  app.post(
    "/api/attendance/liveness-challenge",
    requireRole("student"),
    async (req, res) => {
      const auth = (req as AuthedRequest).auth;
      if (!auth) return res.status(401).json({ message: "Sign in again." });

      try {
        // Phase 1.2: not cleared, with the gate on: no camera check for a time-in,
        // so the student is told why before taking a photo that would be refused.
        if (req.body?.purpose !== "break-end") {
          const notCleared = await deploymentBlock(pool, auth.id);
          if (notCleared) return res.status(403).json(notCleared);
        }
        const student = await pool.query<{ liveness_strict: boolean }>(
          `SELECT liveness_strict FROM students WHERE student_id = $1`,
          [auth.id]
        );
        // Iteration 22: on the strict level, End break also runs the camera check, with the
        // standard prompts. A ticket for it cannot be used for a time-in (its purpose differs).
        if (req.body?.purpose === "break-end") {
          if (!student.rows[0]?.liveness_strict) return res.json({ needed: false });
          const picked = pickLivenessPrompts("standard");
          const ticket = jwt.sign({ purpose: "break-end-check", level: "standard", ...picked }, JWT_SECRET, {
            subject: auth.id,
            expiresIn: `${LIVENESS_TICKET_MINUTES}m`,
            jwtid: randomUUID(),
          });
          return res.json({ needed: true, ticket, level: "standard", ...picked, expires_in: LIVENESS_TICKET_MINUTES * 60 });
        }
        const level: LivenessLevel = student.rows[0]?.liveness_strict ? "strict" : "standard";
        const { prompts, spare } = pickLivenessPrompts(level);
        const ticket = jwt.sign({ purpose: "liveness", level, prompts, spare }, JWT_SECRET, {
          subject: auth.id,
          expiresIn: `${LIVENESS_TICKET_MINUTES}m`,
          // What marks this ticket as spent once a time-in has used it.
          jwtid: randomUUID(),
        });
        // The app counts down the last minute from its own clock, so it is
        // told how long the ticket lasts rather than when it ends.
        return res.json({ ticket, level, prompts, spare, expires_in: LIVENESS_TICKET_MINUTES * 60 });
      } catch (error) {
        console.error("LIVENESS CHALLENGE ERROR:", error);
        return res.status(500).json({ message: "Could not start the camera check." });
      }
    }
  );


  /*
  |--------------------------------------------------------------------------
  | RECORD TIME IN
  |--------------------------------------------------------------------------
  */

  app.post(
    "/api/attendance",
    requireRole("student"),
    upload.single("image"),
    async (req, res) => {
      let uploadedFileName: string | undefined;
      // Set once this request has spent its camera-check ticket.
      let spentTicket: string | undefined;
      try {
        const auth = (req as AuthedRequest).auth;
        const {
          student_id,
          note,
          notes,
        } = req.body;

        if (!student_id) {
          return res.status(400).json({
            message:
              "Student ID is required.",
          });
        }
        if (!auth || !sameId(auth.id, String(student_id))) {
          return res.status(403).json({
            message: "You can only record your own attendance.",
          });
        }
        if (!req.file) {
          return res.status(400).json({
            message: "An attendance photo is required to record time-in.",
          });
        }
        // The app asks for agreement to the privacy notice before the first
        // photo. The server insists on it too only when told to (see
        // services/privacy.ts), so an older copy of the app keeps working.
        if (consentRequired()) {
          const consent = await pool.query<{ privacy_consent_version: string | null }>(
            `SELECT privacy_consent_version FROM students WHERE student_id = $1`,
            [auth.id]
          );
          if (!hasCurrentConsent(consent.rows[0]?.privacy_consent_version)) {
            return res.status(403).json({
              code: "CONSENT_REQUIRED",
              message:
                "Read and agree to the privacy notice before timing in. Reload the app if you are not shown it.",
            });
          }
        }
        // Phase 1.2: with the deployment gate on, only a student cleared for deployment times in.
        const notCleared = await deploymentBlock(pool, auth.id);
        if (notCleared) return res.status(403).json(notCleared);
        // Phase 2.1: where the time-in was made, when the location check is on. Only the distance is kept.
        const geo = await judgeGeo(pool, auth.id, req.body, "online");
        if (!["image/jpeg", "image/jpg", "image/png"].includes(req.file.mimetype)) {
          return res.status(400).json({
            message: "Attendance photo must be a JPG or PNG image.",
          });
        }

        // The photo must come from the in-app camera check, not a chosen file.
        const liveness = readLivenessReport(
          String(student_id),
          req.body.liveness_ticket,
          req.body.liveness_report
        );
        if ("problem" in liveness) {
          return res.status(400).json({ message: liveness.problem });
        }

        // The day's rules (services/dayRules.ts), after the photo and the camera
        // check are read and before the check is spent: a time-in before the window opens is refused with when it opens.
        const timedInAt = new Date();
        const dayRules = await loadDayRuleSettings(pool);
        const dayPlan = await loadDayPlan(pool, String(student_id), phToday(timedInAt), dayRules);
        const verdict = judgeTimeIn(dayPlan, timedInAt, dayRules);
        if (!verdict.ok) {
          return res.status(409).json({
            code: verdict.code,
            opensAt: verdict.opensAt,
            message: verdict.message,
            day: planForApp(dayPlan),
          });
        }

        // One camera check, one time-in: the ticket is spent here, and a
        // second request carrying it is refused whatever else it holds.
        const spent = await pool.query(
          `INSERT INTO liveness_ticket_uses (jti) VALUES ($1) ON CONFLICT (jti) DO NOTHING RETURNING jti`,
          [liveness.ticketId]
        );
        if (spent.rows.length === 0) {
          return res.status(409).json({
            code: "LIVENESS_TICKET_USED",
            message: "This camera check was already used for a time-in. Run it again to time in.",
          });
        }
        spentTicket = liveness.ticketId;

        /*
        |--------------------------------------------------------------------------
        | VERIFY STUDENT
        |--------------------------------------------------------------------------
        */

        const studentResult =
          await pool.query(
            `
          SELECT
            student_id,
            name,
            company
          FROM students
          WHERE student_id = $1
          `,
            [student_id]
          );

        if (
          studentResult.rows.length === 0
        ) {
          return res.status(404).json({
            message:
              "Student does not exist.",
          });
        }

        /*
        |--------------------------------------------------------------------------
        | CHECK TODAY'S ATTENDANCE
        |--------------------------------------------------------------------------
        */

        const existing =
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
            image_url
          FROM attendance
          WHERE student_id = $1
          AND date = CURRENT_DATE
          LIMIT 1
          `,
            [student_id]
          );

        if (
          existing.rows.length > 0
        ) {
          return res.status(409).json({
            message:
              "You already logged attendance today.",
            attendance:
              existing.rows[0],
          });
        }

        /*
        |--------------------------------------------------------------------------
        | IMAGE
        |--------------------------------------------------------------------------
        */

        uploadedFileName = await savePrivateFile(req.file);
        const imageUrl = `/uploads/${uploadedFileName}`;

        /*
        |--------------------------------------------------------------------------
        | NOTE
        |--------------------------------------------------------------------------
        */

        const submittedNote =
          typeof note === "string"
            ? note
            : typeof notes === "string"
              ? notes
              : null;

        const cleanNote =
          submittedNote &&
          submittedNote.trim() !== ""
            ? submittedNote.trim()
            : null;

        /*
        |--------------------------------------------------------------------------
        | INSERT ATTENDANCE
        |--------------------------------------------------------------------------
        |
        | NOW() is Philippine time because the PostgreSQL
        | connection is opened with PH_PG_OPTIONS (services/phTime.ts).
        |
        */

        const result =
          await pool.query(
            `
          INSERT INTO attendance
          (
            student_id,
            date,
            time_in,
            break_time,
            break_end_time,
            time_out,
            hours,
            note,
            status,
            image_url,
            capture_method,
            liveness_checks,
            session,
            credited_from,
            late_minutes,
            scheduled_start,
            credited_until,
            geo_status,
            geo_distance_m,
            geo_source,
            geo_needs_review
          )
          VALUES
          (
            $1,
            $5::date,
            $6::timestamptz,
            NULL,
            NULL,
            NULL,
            NULL,
            $2,
            'Pending',
            $3,
            'liveness',
            $4::jsonb,
            $7,
            $8::timestamptz,
            $9,
            $10::time,
            $11::timestamptz,
            $12,
            $13,
            $14,
            COALESCE($15::boolean, FALSE)
          )
          RETURNING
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
            capture_method,
            ${DAY_RULE_COLUMNS}
          `,
            [
              student_id,
              cleanNote,
              imageUrl,
              JSON.stringify(liveness.report),
              dayPlan.date,
              timedInAt,
              verdict.session,
              verdict.creditedFrom,
              verdict.lateMinutes,
              verdict.scheduledStart,
              verdict.creditedUntil,
              geo?.status ?? null,
              geo?.distance_m ?? null,
              geo?.source ?? null,
              geo?.needs_review ?? false,
            ]
          );
          result.rows[0].day = planForApp(dayPlan);

        // Feature 7: alert the assigned supervisor that a new log is waiting
        // for verification. A notification failure must not undo the log.
        try {
          const owner = await pool.query<{ name: string; supervisor_id: string | null }>(
            `SELECT name, supervisor_id FROM students WHERE student_id = $1`,
            [student_id]
          );
          const supervisorId = owner.rows[0]?.supervisor_id;
          if (supervisorId) {
            await createNotification({
              supervisorId,
              title: "Attendance log awaiting verification",
              message: `${owner.rows[0].name} timed in on ${result.rows[0].date}. Review the attendance photo and confirm the log.`,
              type: "attendance",
              entity: { type: "attendance", id: result.rows[0].id },
            });
          }
        } catch (notifyError) {
          console.error("TIME-IN SUPERVISOR NOTIFICATION ERROR:", notifyError);
        }

        return res.status(201).json({
          message:
            "Attendance recorded successfully.",
          attendance:
            result.rows[0],
        });
      } catch (error) {
        if (uploadedFileName) {
          await deletePrivateFile(uploadedFileName).catch((cleanupError) => {
            console.error("FAILED TO REMOVE UNRECORDED ATTENDANCE PHOTO:", cleanupError);
          });
        }
        // Two time-in requests raced past the "already logged" check; the
        // unique index on (student_id, date) let only the first one through.
        if ((error as { code?: string })?.code === "23505") {
          return res.status(409).json({
            message: "You already logged attendance today.",
          });
        }
        // The time-in failed on the server's side, not the student's: give
        // the ticket back so the same camera check can be sent again.
        if (spentTicket) {
          await pool
            .query(`DELETE FROM liveness_ticket_uses WHERE jti = $1`, [spentTicket])
            .catch(() => undefined);
        }
        console.error(
          "TIME-IN ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to record attendance.",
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
  | STEPS RECORDED OFFLINE
  |--------------------------------------------------------------------------
  |
  | Break, back-to-work and time-out may carry `occurred_at` (when the button
  | was pressed) and `client_request_id` (the app's own id for the action),
  | sent together by a phone that had no connection at the time. The rules are
  | in services/offlineActions.ts. A request with neither field is a live one
  | and takes this server's clock, exactly as before.
  |
  */

  type AttendanceStep = {
    at: Date | null;
    requestId: string | null;
    /** How far the phone's clock was from the server's, for a step sent from offline; null when not measured. */
    skewSeconds?: number | null;
  };

  /**
   * Works out the time to record for a break, back-to-work or time-out.
   * Returns null when it has already answered the request itself: with the
   * first answer again when the same action is sent twice, or with the reason
   * the offline time cannot be used.
   */
  async function attendanceStepFor(
    req: express.Request,
    res: express.Response,
    action: OfflineAction
  ): Promise<AttendanceStep | null> {
    const auth = (req as AuthedRequest).auth;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.occurred_at === undefined && body.client_request_id === undefined) {
      return { at: null, requestId: null };
    }

    const logId = Number(req.params.id);
    if (typeof body.client_request_id === "string" && Number.isInteger(logId)) {
      const seen = await pool.query<{
        student_id: string;
        attendance_id: number;
        action: string;
        response: unknown;
      }>(
        `SELECT student_id, attendance_id, action, response
       FROM offline_action_ledger WHERE client_request_id = $1`,
        [body.client_request_id]
      );
      if (seen.rows.length > 0) {
        const first = seen.rows[0];
        if (
          sameId(first.student_id, auth?.id) &&
          first.attendance_id === logId &&
          first.action === action
        ) {
          res.json({
            message: "Already recorded.",
            attendance: first.response,
            replayed: true,
          });
        } else {
          res.status(409).json({ message: "That request id was used for something else." });
        }
        return null;
      }
    }

    const log = Number.isInteger(logId)
      ? await pool.query<LogTimes>(
          `SELECT time_in, break_time, break_end_time
         FROM attendance WHERE id = $1 AND student_id = $2`,
          [logId, auth?.id]
        )
      : { rows: [] as LogTimes[] };

    const stamp = readOfflineStamp(body, action, log.rows[0] ?? null);
    if (stamp.kind === "invalid") {
      res.status(stamp.status).json({ message: stamp.message });
      return null;
    }
    return stamp.kind === "offline"
      ? { at: stamp.occurredAt, requestId: stamp.requestId, skewSeconds: readClockSkew(body) }
      : { at: null, requestId: null };
  }

  /**
   * The day's rules for a lunch step (services/dayRules.ts): refused on an
   * afternoon-only or a morning-only day, answered here. Otherwise the day's
   * plan, for marking a late return. A log from before the rules (no session)
   * has no plan and is never refused.
   */
  async function lunchRulesFor(
    res: express.Response,
    logId: string,
    studentId: string
  ): Promise<{ plan: Awaited<ReturnType<typeof loadDayPlan>> | null } | null> {
    const log = await pool.query<{ session: string | null; date: string }>(
      `SELECT session, TO_CHAR(date, 'YYYY-MM-DD') AS date FROM attendance WHERE id = $1 AND student_id = $2`,
      [logId, studentId]
    );
    const row = log.rows[0];
    if (!row || !row.session) return { plan: null };
    const plan = await loadDayPlan(pool, studentId, row.date);
    const lunch = judgeLunch(row.session, plan);
    if (!lunch.ok) {
      res.status(409).json({ code: lunch.code, message: lunch.message });
      return null;
    }
    return { plan };
  }

  /**
   * Iteration 22: how a step was confirmed (services/passkeys.ts), written on
   * its log and, for a step sent later, on its ledger row. Never refuses the
   * step and never fails it: a passkey is asked for, not required (D7).
   */
  async function confirmStepMade(
    req: express.Request,
    step: PasskeyStep,
    log: { id: number; student_id: string; date: string },
    sent: AttendanceStep
  ): Promise<void> {
    try {
      const verification = await verifyStep(pool, String(log.student_id), step, String(log.date).slice(0, 10), (req.body ?? {}) as Record<string, unknown>);
      await recordStepVerification(pool, Number(log.id), step, verification);
      if (sent.requestId) {
        await pool.query(`UPDATE offline_action_ledger SET verification = $2::jsonb WHERE client_request_id = $1`, [sent.requestId, JSON.stringify(verification)]);
      }
    } catch (error) {
      console.error("STEP VERIFICATION ERROR:", error);
    }
  }

  /**
   * Iteration 22: on the strict level, End break also runs the camera check
   * (standard prompts). Recorded beside the step, never refused for: 'passed'
   * with a used ticket, 'missing' online without one, 'offline' for a step
   * sent later (the check is not run with no connection).
   */
  async function recordEndBreakCamera(req: express.Request, log: { id: number; student_id: string }, sent: AttendanceStep): Promise<void> {
    try {
      const strict = await pool.query<{ liveness_strict: boolean }>(`SELECT liveness_strict FROM students WHERE student_id = $1`, [log.student_id]);
      if (!strict.rows[0]?.liveness_strict) return;
      let camera = sent.at ? "offline" : "missing";
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.liveness_ticket) {
        const read = readLivenessReport(String(log.student_id), body.liveness_ticket, body.liveness_report, "break-end-check");
        if ("problem" in read) camera = "failed";
        else {
          const spent = await pool.query(`INSERT INTO liveness_ticket_uses (jti) VALUES ($1) ON CONFLICT (jti) DO NOTHING RETURNING jti`, [read.ticketId]);
          camera = spent.rows.length > 0 ? "passed" : "failed";
        }
      }
      await pool.query(
        `UPDATE attendance SET step_verifications = jsonb_set(COALESCE(step_verifications, '{}'::jsonb), '{break-end,camera}', to_jsonb($2::text), true)
       WHERE id = $1 AND step_verifications ? 'break-end'`,
        [log.id, camera]
      );
    } catch (error) {
      console.error("END BREAK CAMERA ERROR:", error);
    }
  }

  /** Remembers an offline action by its id, so sending it again changes nothing. */
  /** The most tasks one day's log can be linked to. */
  const MAX_WORKED_TASKS = 20;

  /**
   * Reads the tasks a student says they worked on, or says what is wrong
   * with the list. Every id must be a task assigned to that student; a list
   * naming someone else's task is refused whole, not quietly trimmed.
   */
  async function workedTaskIds(
    value: unknown,
    studentId: string
  ): Promise<{ ids: number[] } | { problem: string }> {
    if (value === undefined || value === null) return { ids: [] };
    if (!Array.isArray(value)) return { problem: "Send the tasks you worked on as a list." };
    if (value.length > MAX_WORKED_TASKS) {
      return { problem: `Choose at most ${MAX_WORKED_TASKS} tasks.` };
    }
    const ids = [...new Set(value.map((item) => Number(item)))];
    if (ids.some((id) => !Number.isSafeInteger(id) || id < 1)) {
      return { problem: "That is not a task." };
    }
    if (ids.length === 0) return { ids: [] };
    const mine = await pool.query<{ id: number }>(
      `SELECT id FROM tasks WHERE id = ANY($1::int[]) AND student_id = $2 AND ${released()}`,
      [ids, studentId]
    );
    if (mine.rows.length !== ids.length) {
      return { problem: "You can only choose tasks that are assigned to you." };
    }
    return { ids };
  }

  async function rememberOfflineStep(
    step: AttendanceStep,
    action: OfflineAction,
    attendance: { id: number; student_id: string }
  ): Promise<void> {
    if (!step.at || !step.requestId) return;
    try {
      await pool.query(
        `INSERT INTO offline_action_ledger
         (client_request_id, student_id, attendance_id, action, occurred_at, response, clock_skew_seconds)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (client_request_id) DO NOTHING`,
        [step.requestId, attendance.student_id, attendance.id, action, step.at, JSON.stringify(attendance), step.skewSeconds ?? null]
      );
      // The log keeps the largest gap seen on any of its steps.
      if (step.skewSeconds !== undefined && step.skewSeconds !== null) {
        await pool.query(
          `UPDATE attendance SET clock_skew_seconds = $2
         WHERE id = $1 AND (clock_skew_seconds IS NULL OR ABS($2::int) > ABS(clock_skew_seconds))`,
          [attendance.id, step.skewSeconds]
        );
      }
    } catch (error) {
      // The step itself is saved; only the note for a repeat is missing. A
      // repeat then gets "already recorded", which the app treats as done.
      console.error("OFFLINE LEDGER ERROR:", error);
    }
  }

  /*
  |--------------------------------------------------------------------------
  | RECORD BREAK START
  |--------------------------------------------------------------------------
  */

  // scope: a student's own log only (the UPDATE below binds student_id to the signed-in id)
  app.put(
    "/api/attendance/:id/break",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const {
          id,
        } = req.params;
        const step = await attendanceStepFor(req, res, "break");
        if (!step) return;
        if (!(await lunchRulesFor(res, String(id), String(auth?.id)))) return;

        const result =
          await pool.query(
            `
          UPDATE attendance
          SET
            break_time = COALESCE($3::timestamptz, NOW()),
            recorded_offline = recorded_offline OR $3::timestamptz IS NOT NULL
          WHERE id = $1
          AND student_id = $2
          AND break_time IS NULL
          AND time_out IS NULL
          RETURNING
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
            recorded_offline,
            ${DAY_RULE_COLUMNS}
          `,
            [id, auth?.id, step.at]
          );

        if (
          result.rows.length === 0
        ) {
          return res.status(404).json({
            message:
              "Attendance record not found, or your lunch break is already recorded.",
          });
        }

        await rememberOfflineStep(step, "break", result.rows[0]);
        await confirmStepMade(req, "break", result.rows[0], step);

        return res.json({
          message:
            "Lunch break recorded.",
          attendance:
            result.rows[0],
        });
      } catch (error) {
        console.error(
          "BREAK ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to record your lunch break.",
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
  | RECORD BREAK END / RETURN FROM BREAK
  |--------------------------------------------------------------------------
  */

  // scope: own log only: the UPDATE is WHERE id = $1 AND student_id = $2 (the signed-in student's id); another's is 404 (homes.test.cjs).
  app.put(
    "/api/attendance/:id/break-end",
    requireRole("student"),
    async (req, res) => {
      const {
        id,
      } = req.params;

      try {
        const auth = (req as AuthedRequest).auth;
        const step = await attendanceStepFor(req, res, "break-end");
        if (!step) return;
        const rules = await lunchRulesFor(res, String(id), String(auth?.id));
        if (!rules) return;
        // Back after the lunch end is marked, judged at the real time of a step sent later.
        const backAt = step.at ? correctedTime(step.at, step.skewSeconds) : new Date();
        const lunchLate = lunchLateMinutes(rules.plan, backAt, await loadDayRuleSettings(pool));

        const result =
          await pool.query(
            `
          UPDATE attendance
          SET
            break_end_time = COALESCE($3::timestamptz, NOW()),
            recorded_offline = recorded_offline OR $3::timestamptz IS NOT NULL,
            lunch_late_minutes = CASE WHEN session IS NULL THEN lunch_late_minutes ELSE $4::int END
          WHERE id = $1
          AND student_id = $2
          AND break_time IS NOT NULL
          AND break_end_time IS NULL
          AND time_out IS NULL
          RETURNING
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
            recorded_offline,
            ${DAY_RULE_COLUMNS}
          `,
            [id, auth?.id, step.at, lunchLate]
          );

        if (
          result.rows.length === 0
        ) {
          return res.status(404).json({
            message:
              "Attendance record not found, or your end of break is already recorded.",
          });
        }

        await rememberOfflineStep(step, "break-end", result.rows[0]);
        await confirmStepMade(req, "break-end", result.rows[0], step);
        await recordEndBreakCamera(req, result.rows[0], step);

        // A rejected photo not yet retaken: the window closes at "Back from
        // lunch" (services/photoRedo.ts); the minute job then closes the day.
        await pool.query(
          `UPDATE attendance SET photo_redo_due_at = break_end_time
         WHERE id = $1 AND photo_redo_status = 'required' AND photo_redo_due_at IS NULL`,
          [result.rows[0].id]
        ).catch((error) => console.error("PHOTO REDO WINDOW ERROR:", error));

        return res.status(200).json({
          message:
            "End break recorded.",
          attendance:
            result.rows[0],
        });
      } catch (error) {
        console.error(
          "BREAK-END ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to record the end of your break.",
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
  | RECORD TIME OUT
  |--------------------------------------------------------------------------
  */

  app.put(
    "/api/attendance/:id/time-out",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const {
          id,
        } = req.params;

        /*
        |--------------------------------------------------------------------------
        | TIME OUT
        |--------------------------------------------------------------------------
        |
        | NOW() = Philippine Time because the database
        | connection is opened with PH_PG_OPTIONS.
        |
        | $4 is the time the button was pressed, for a time-out recorded while
        | the phone was offline; it is NULL for a live request.
        |
        */
        const step = await attendanceStepFor(req, res, "time-out");
        if (!step) return;

        // What the student did today. Optional here, so an older copy of the
        // app that does not send it still works; when it is sent it has to say
        // something. The app itself asks for it at every time-out.
        let accomplishments: string | null = null;
        if (req.body?.accomplishments !== undefined && req.body.accomplishments !== null) {
          const written =
            typeof req.body.accomplishments === "string" ? req.body.accomplishments.trim() : "";
          if (written.length < ACCOMPLISHMENT_MIN || written.length > ACCOMPLISHMENT_MAX) {
            return res.status(400).json({
              message: `Say what you accomplished today in ${ACCOMPLISHMENT_MIN} to ${ACCOMPLISHMENT_MAX} characters.`,
            });
          }
          accomplishments = written;
        }

        // Which of their tasks they worked on today. Optional: a time-out
        // that names none, or an older copy of the app, links nothing.
        const worked = await workedTaskIds(req.body?.task_ids, String(auth?.id));
        if ("problem" in worked) {
          return res.status(400).json({ message: worked.problem });
        }

        const result =
          await pool.query(
            `
          UPDATE attendance
          SET
            time_out = COALESCE($4::timestamptz, NOW()),
            recorded_offline = recorded_offline OR $4::timestamptz IS NOT NULL,
            accomplishments = COALESCE($5::text, accomplishments),

            -- A break still open at time-out ends now.
            break_end_time = CASE
              WHEN break_time IS NOT NULL
              THEN COALESCE(break_end_time, COALESCE($4::timestamptz, NOW()))
              ELSE break_end_time
            END,

            -- Rendered hours exclude the recorded break, and stop at the
            -- scheduled end unless overtime was approved (services/creditedHours.ts).
            hours = ${hoursSql({
              alias: "attendance",
              start: "COALESCE(attendance.credited_from, attendance.time_in)",
              end: "COALESCE($4::timestamptz, NOW())",
              breakStart: "attendance.break_time",
              breakEnd: "CASE WHEN attendance.break_time IS NOT NULL THEN COALESCE(attendance.break_end_time, COALESCE($4::timestamptz, NOW())) END",
            })},

            -- A time-in the supervisor recorded in person was approved by them
            -- on the spot, so the finished day needs no second review.
            status = CASE
              WHEN capture_method = 'supervisor' AND status = 'Pending'
              THEN 'Verified' ELSE status
            END,
            verified_by = CASE
              WHEN capture_method = 'supervisor' AND status = 'Pending'
              THEN recorded_by ELSE verified_by
            END,
            verifier_role = CASE
              WHEN capture_method = 'supervisor' AND status = 'Pending'
              THEN 'supervisor' ELSE verifier_role
            END,
            verified_at = CASE
              WHEN capture_method = 'supervisor' AND status = 'Pending'
              THEN NOW() ELSE verified_at
            END

          WHERE id = $1
          AND student_id = $2
          AND time_out IS NULL
          AND time_in IS NOT NULL
          -- A log left open from an earlier day is closed through the
          -- missed time-out route, which asks for the real time and a reason.
          AND time_in > COALESCE($4::timestamptz, NOW()) - make_interval(hours => $3)

          RETURNING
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
            capture_method,
            recorded_offline,
            accomplishments
          `,
            [id, auth?.id, MAX_SHIFT_HOURS, step.at, accomplishments]
          );

        if (
          result.rows.length === 0
        ) {
          const stale = await pool.query(
            `SELECT 1 FROM attendance
           WHERE id = $1 AND student_id = $2 AND time_out IS NULL`,
            [id, auth?.id]
          );
          if (stale.rows.length > 0) {
            return res.status(409).json({
              message: `This log was left open for more than ${MAX_SHIFT_HOURS} hours. Enter the time you actually left as a missed time-out instead.`,
            });
          }
          return res.status(404).json({
            message:
              "Attendance record not found or time-out was already recorded.",
          });
        }

        // A time-in the supervisor recorded in person is verified here, which
        // ends a strict camera check (services/liveness.ts).
        if (result.rows[0].status === "Verified") {
          await syncLivenessStrict(pool, String(result.rows[0].student_id)).catch((error) =>
            console.error("LIVENESS LEVEL ERROR:", error)
          );
        }

        // The links are extra to the time-out: if they cannot be saved the
        // time-out still stands, with its note.
        result.rows[0].tasks = [];
        if (worked.ids.length > 0) {
          try {
            const linked = await pool.query(
              `WITH added AS (
               INSERT INTO attendance_tasks (attendance_id, task_id)
               SELECT $1, UNNEST($2::int[])
               ON CONFLICT DO NOTHING
               RETURNING task_id
             )
             SELECT t.id, t.title FROM tasks t WHERE t.id IN (SELECT task_id FROM added) ORDER BY t.id`,
              [result.rows[0].id, worked.ids]
            );
            result.rows[0].tasks = linked.rows;
          } catch (linkError) {
            console.error("TIME-OUT TASK LINK ERROR:", linkError);
          }
        }

        await rememberOfflineStep(step, "time-out", result.rows[0]);
        await confirmStepMade(req, "time-out", result.rows[0], step);
        await markActed(pool, String(result.rows[0].student_id), { titles: ["Did you forget to time out?"] });

        // A day the supervisor recorded in person is already verified: count its
        // hours and tell the student, instead of asking the supervisor again.
        if (
          result.rows[0].capture_method === "supervisor" &&
          result.rows[0].status === "Verified"
        ) {
          try {
            await syncCompletion(String(result.rows[0].student_id));
            await createNotification({
              studentId: result.rows[0].student_id,
              title: "Attendance verified",
              message: `Your attendance for ${result.rows[0].date} was verified. Your supervisor recorded your time-in in person.`,
              type: "attendance",
              entity: { type: "attendance", id: result.rows[0].id },
            });
          } catch (notifyError) {
            console.error("TIME-OUT AUTO-VERIFY FOLLOW-UP ERROR:", notifyError);
          }
          return res.json({
            message: "Time-out recorded successfully.",
            attendance: result.rows[0],
          });
        }

        // The supervisor was told at time-in; the log only becomes verifiable
        // now, so tell them again. A failure here must not undo the time-out.
        try {
          const owner = await pool.query<{ name: string; supervisor_id: string | null }>(
            `SELECT name, supervisor_id FROM students WHERE student_id = $1`,
            [result.rows[0].student_id]
          );
          if (owner.rows[0]?.supervisor_id) {
            await createNotification({
              supervisorId: owner.rows[0].supervisor_id,
              entity: { type: "attendance", id: result.rows[0]?.id },
              title: "Attendance log ready to verify",
              message: `${owner.rows[0].name} timed out on ${result.rows[0].date} with ${result.rows[0].hours} hours.`,
              type: "attendance",
            });
          }
        } catch (notifyError) {
          console.error("TIME-OUT SUPERVISOR NOTIFICATION ERROR:", notifyError);
        }

        return res.json({
          message:
            "Time-out recorded successfully.",
          attendance:
            result.rows[0],
        });
      } catch (error) {
        console.error(
          "TIME-OUT ERROR:",
          error
        );

        return res.status(500).json({
          message:
            "Failed to record time-out.",
          error:
            error instanceof Error
              ? error.message
              : String(error),
        });
      }
    }
  );
}
