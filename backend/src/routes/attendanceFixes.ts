/*
| A student's attendance corrections, and rejecting and retaking a time-in photo.
|
| G-4: cut out of server.ts unchanged. server.ts calls registerAttendanceFixRoutes at
| the same point in its route order as before.
*/
import type { Express } from "express";
import type { ServerDeps, AuthedRequest } from "../server";
import { ATTENDANCE_COLUMNS, MAX_SHIFT_HOURS } from "../services/attendanceColumns";
import { hoursSql } from "../services/creditedHours";
import { syncLivenessStrict } from "../services/liveness";
import { markActed } from "../services/notificationKinds";
import { REDO_UNDO_MINUTES, redoWindow } from "../services/photoRedo";
import { deletePrivateFile, savePrivateFile } from "../services/privateFileStore";
import { staleDecision } from "../services/versions";

export function registerAttendanceFixRoutes(app: Express, deps: Pick<ServerDeps, "createNotification" | "pool" | "readLivenessReport" | "requireRole" | "upload">): void {
  const { createNotification, pool, readLivenessReport, requireRole, upload } = deps;

  /*
  |--------------------------------------------------------------------------
  | ATTENDANCE CORRECTIONS (student)
  |--------------------------------------------------------------------------
  |
  | Two situations used to be dead ends for a student:
  |
  |  - They forgot to time out. The log stays open, can never be verified,
  |    and the ordinary time-out would record "now", days later.
  |  - Their log was rejected. One log is allowed per day, so they could not
  |    submit it again.
  |
  | Both routes put the log back in front of the supervisor as Pending, with
  | the student's explanation attached. The supervisor still decides.
  |
  */

  async function notifyLogOwnerSupervisor(
    studentId: string,
    title: string,
    buildMessage: (studentName: string) => string
  ): Promise<void> {
    try {
      const owner = await pool.query<{ name: string; supervisor_id: string | null }>(
        `SELECT name, supervisor_id FROM students WHERE student_id = $1`,
        [studentId]
      );
      if (owner.rows[0]?.supervisor_id) {
        await createNotification({
          supervisorId: owner.rows[0].supervisor_id,
          title,
          message: buildMessage(owner.rows[0].name),
          type: "attendance",
        });
      }
    } catch (error) {
      console.error("ATTENDANCE CORRECTION NOTIFICATION ERROR:", error);
    }
  }


  app.put(
    "/api/attendance/:id/late-time-out",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const reason =
          typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
        const timeOut = new Date(String(req.body?.time_out || ""));

        if (Number.isNaN(timeOut.getTime())) {
          return res.status(400).json({
            message: "Enter the time you actually left.",
          });
        }
        if (reason.length < 5) {
          return res.status(400).json({
            message: "Explain briefly why the time-out was not recorded on the day.",
          });
        }

        const current = await pool.query<{
          time_in: Date;
          break_time: Date | null;
          break_end_time: Date | null;
          time_out: Date | null;
          is_past: boolean;
        }>(
          `SELECT time_in, break_time, break_end_time, time_out,
                (date < CURRENT_DATE) AS is_past
         FROM attendance WHERE id = $1 AND student_id = $2`,
          [req.params.id, auth?.id]
        );
        const log = current.rows[0];
        if (!log) {
          return res.status(404).json({ message: "Attendance record not found." });
        }
        if (log.time_out) {
          return res.status(409).json({
            message: "This log already has a time-out.",
          });
        }
        if (!log.is_past) {
          return res.status(409).json({
            message: "Today's log is still open. Use Time out instead.",
          });
        }

        const lastRecorded = log.break_end_time || log.break_time || log.time_in;
        if (timeOut.getTime() <= new Date(lastRecorded).getTime()) {
          return res.status(400).json({
            message: log.break_time
              ? "The time-out must be after your lunch."
              : "The time-out must be after your time-in.",
          });
        }
        if (timeOut.getTime() > Date.now()) {
          return res.status(400).json({
            message: "The time-out cannot be in the future.",
          });
        }
        if (
          timeOut.getTime() - new Date(log.time_in).getTime() >
          MAX_SHIFT_HOURS * 3_600_000
        ) {
          return res.status(400).json({
            message: `The time-out must be within ${MAX_SHIFT_HOURS} hours of your time-in.`,
          });
        }

        const result = await pool.query(
          `
        UPDATE attendance
        SET
          time_out = $3::timestamp,
          -- A break still open at time-out ends then.
          break_end_time = CASE
            WHEN break_time IS NOT NULL THEN COALESCE(break_end_time, $3::timestamp)
            ELSE break_end_time
          END,
          -- Rendered hours exclude the recorded break, and stop at the
          -- scheduled end unless overtime was approved (services/creditedHours.ts).
          hours = ${hoursSql({
            alias: "attendance",
            start: "COALESCE(attendance.credited_from, attendance.time_in)",
            end: "$3::timestamp",
            breakStart: "attendance.break_time",
            breakEnd: "CASE WHEN attendance.break_time IS NOT NULL THEN COALESCE(attendance.break_end_time, $3::timestamp) END",
          })},
          status = 'Pending',
          correction_note = $4,
          corrected_at = NOW()
        WHERE id = $1
        AND student_id = $2
        AND time_out IS NULL
        RETURNING ${ATTENDANCE_COLUMNS}
        `,
          [req.params.id, auth?.id, timeOut, `Time-out entered late. ${reason}`]
        );
        if (result.rows.length === 0) {
          return res.status(409).json({
            message: "This log already has a time-out.",
          });
        }

        await markActed(pool, String(auth?.id), { titles: ["Did you forget to time out?"] });
        await notifyLogOwnerSupervisor(
          String(auth?.id),
          "Late time-out to review",
          (name) =>
            `${name} entered a missed time-out for ${result.rows[0].date}. Check the time and their reason before verifying.`
        );

        return res.json({
          message: "Time-out saved. Your supervisor will review it.",
          attendance: result.rows[0],
        });
      } catch (error) {
        console.error("LATE TIME-OUT ERROR:", error);
        return res.status(500).json({
          message: "Failed to save the time-out.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  app.post(
    "/api/attendance/:id/resubmit",
    requireRole("student"),
    upload.single("image"),
    async (req, res) => {
      let uploadedFileName: string | undefined;
      let saved = false;
      try {
        const auth = (req as AuthedRequest).auth;
        const explanation =
          typeof req.body?.explanation === "string"
            ? req.body.explanation.trim()
            : "";
        if (explanation.length < 5) {
          return res.status(400).json({
            message: "Explain what you corrected or why the log is accurate.",
          });
        }
        if (
          req.file &&
          !["image/jpeg", "image/jpg", "image/png"].includes(req.file.mimetype)
        ) {
          return res.status(400).json({
            message: "The replacement photo must be a JPG or PNG image.",
          });
        }

        const current = await pool.query<{ status: string; image_url: string | null }>(
          `SELECT status, image_url FROM attendance WHERE id = $1 AND student_id = $2`,
          [req.params.id, auth?.id]
        );
        if (current.rows.length === 0) {
          return res.status(404).json({ message: "Attendance record not found." });
        }
        if (current.rows[0].status !== "Rejected") {
          return res.status(409).json({
            message: "Only a rejected log can be sent for another review.",
          });
        }

        let newImageUrl: string | null = null;
        if (req.file) {
          uploadedFileName = await savePrivateFile(req.file);
          newImageUrl = `/uploads/${uploadedFileName}`;
        }

        const result = await pool.query(
          `
        UPDATE attendance
        SET
          status = 'Pending',
          correction_note = $3,
          corrected_at = NOW(),
          image_url = COALESCE($4, image_url),
          -- A replacement photo is one the student chose, so the log no longer
          -- counts as camera-checked and the reviewer is told so.
          capture_method = CASE WHEN $4::text IS NULL THEN capture_method ELSE NULL END,
          liveness_checks = CASE WHEN $4::text IS NULL THEN liveness_checks ELSE NULL END
        WHERE id = $1
        AND student_id = $2
        AND status = 'Rejected'
        RETURNING ${ATTENDANCE_COLUMNS}
        `,
          [req.params.id, auth?.id, explanation, newImageUrl]
        );
        if (result.rows.length === 0) {
          throw new Error("The log changed while it was being resubmitted.");
        }
        saved = true;

        // The replaced photo is no longer referenced by anything.
        const oldFile = current.rows[0].image_url?.split("/").pop();
        if (newImageUrl && oldFile) {
          await deletePrivateFile(oldFile).catch((cleanupError) => {
            console.error("FAILED TO REMOVE REPLACED ATTENDANCE PHOTO:", cleanupError);
          });
        }

        await notifyLogOwnerSupervisor(
          String(auth?.id),
          "Attendance log awaiting verification",
          (name) =>
            `${name} asked for another review of their rejected log for ${result.rows[0].date}.`
        );

        return res.json({
          message: "Sent back to your supervisor for another review.",
          attendance: result.rows[0],
        });
      } catch (error) {
        if (uploadedFileName && !saved) {
          await deletePrivateFile(uploadedFileName).catch((cleanupError) => {
            console.error("FAILED TO REMOVE UNUSED ATTENDANCE PHOTO:", cleanupError);
          });
        }
        console.error("RESUBMIT ATTENDANCE ERROR:", error);
        return res.status(500).json({
          message: "Failed to resubmit the log.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | REJECT THE TIME-IN PHOTO, AND RETAKE IT
  |--------------------------------------------------------------------------
  |
  | "Reject time-in" is for a photo that is unusable while the student is
  | plausibly at work: only today's open log, with a reason. The log stays
  | open and Pending, its hours keep counting, the student's time-ins move to
  | the strict camera check, and a window opens to take a new photo
  | (services/photoRedo.ts). The whole day is rejected through the decision
  | route instead ("Reject attendance").
  |
  */

  app.post(
    "/api/attendance/:id/reject-time-in",
    requireRole("supervisor"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth!;
        const id = String(req.params.id);
        if (!/^\d{1,15}$/.test(id)) return res.status(404).json({ message: "Attendance record not found." });
        // Iteration 12: decided by someone else since it was opened? Say so, with how it is now.
        const stale = await staleDecision(pool, "attendance", id, req.body, auth);
        if (stale) return res.status(409).json(stale);
        const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
        if (reason.length < 5) {
          return res.status(400).json({ message: "Say what is wrong with the photo. The intern will see it." });
        }
        const current = await pool.query<{
          student_id: string;
          name: string;
          date: string;
          is_today: boolean;
          status: string;
          time_out: Date | null;
          image_url: string | null;
          photo_redo_status: string | null;
          break_time: Date | null;
          break_end_time: Date | null;
        }>(
          `SELECT a.student_id, s.name, TO_CHAR(a.date, 'YYYY-MM-DD') AS date, (a.date = CURRENT_DATE) AS is_today,
                a.status, a.time_out, a.image_url, a.photo_redo_status, a.break_time, a.break_end_time
         FROM attendance a JOIN students s ON s.student_id = a.student_id
         WHERE a.id = $1 AND s.supervisor_id = $2`,
          [id, auth.id]
        );
        const log = current.rows[0];
        if (!log) return res.status(404).json({ message: "Attendance record not found." });
        if (!log.is_today || log.time_out || log.status !== "Pending") {
          return res.status(409).json({
            code: "NOT_OPEN_TODAY",
            message: "Only the photo of today's open log can be rejected. Reject the attendance instead.",
          });
        }
        if (!log.image_url) {
          return res.status(409).json({ code: "NO_PHOTO", message: "This log has no photo to reject. Reject the attendance instead." });
        }
        if (log.photo_redo_status === "required") {
          return res.status(409).json({ code: "REDO_ALREADY_REQUIRED", message: "A new photo is already being waited for on this log." });
        }

        const window = redoWindow(log);
        const updated = await pool.query<{ photo_redo_due_at: string | null; due_clock: string | null }>(
          `UPDATE attendance
         SET rejection_scope = 'time_in',
             photo_rejection_reason = $2,
             photo_rejected_at = NOW(),
             photo_rejected_by = $3,
             photo_redo_status = 'required',
             photo_redo_due_at = CASE WHEN $4::int IS NULL THEN NULL ELSE NOW() + make_interval(mins => $4::int) END
         WHERE id = $1 AND time_out IS NULL AND status = 'Pending'
         RETURNING photo_redo_due_at, TO_CHAR(photo_redo_due_at, 'FMHH12:MI AM') AS due_clock`,
          [id, reason, auth.id, window.closes === "minutes" ? window.minutes : null]
        );
        if (updated.rows.length === 0) {
          return res.status(409).json({ code: "NOT_OPEN_TODAY", message: "This log changed while you had it open. Check it again." });
        }
        await syncLivenessStrict(pool, log.student_id).catch((error) => console.error("LIVENESS LEVEL ERROR:", error));

        const deadline =
          window.closes === "minutes"
            ? `by ${updated.rows[0].due_clock}`
            : "before you tap End break (or before you time out, if you take no lunch)";
        await createNotification({
          studentId: log.student_id,
          entity: { type: "attendance", id: Number(id) },
          title: "Time-in photo rejected",
          message: `Your time-in photo for today was rejected. Reason: ${reason} Keep working: your hours still count. Retake your photo ${deadline} from the Today page, or the day is marked absent. You can also appeal to the OJT coordinator within 7 days.`,
          type: "attendance",
        });
        return res.json({
          message: "Time-in photo rejected. The intern has been asked to retake it.",
          attendance: { id: Number(id), photo_redo_status: "required", photo_redo_due_at: updated.rows[0].photo_redo_due_at },
          closes: window.closes,
        });
      } catch (error) {
        console.error("REJECT TIME-IN ERROR:", error);
        return res.status(500).json({ message: "Failed to reject the time-in photo." });
      }
    }
  );

  /*
  | A photo rejection made by mistake can be taken back by the supervisor who
  | made it, for REDO_UNDO_MINUTES, while no new photo has been taken: the
  | log is as it was, and the student is told. After that, an appeal remains.
  */
  app.post(
    "/api/attendance/:id/reject-time-in/undo",
    requireRole("supervisor"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth!;
        const id = String(req.params.id);
        if (!/^\d{1,15}$/.test(id)) return res.status(404).json({ message: "Attendance record not found." });
        const result = await pool.query<{ student_id: string; date: string }>(
          `UPDATE attendance a
         SET rejection_scope = NULL,
             photo_rejection_reason = NULL,
             photo_rejected_at = NULL,
             photo_rejected_by = NULL,
             photo_redo_status = NULL,
             photo_redo_due_at = NULL,
             photo_redo_reminded_at = NULL
         FROM students s
         WHERE a.id = $1 AND s.student_id = a.student_id AND s.supervisor_id = $2
           AND a.photo_redo_status = 'required'
           AND a.photo_rejected_by = $2
           AND a.photo_rejected_at > NOW() - make_interval(mins => $3)
         RETURNING a.student_id, TO_CHAR(a.date, 'YYYY-MM-DD') AS date`,
          [id, auth.id, REDO_UNDO_MINUTES]
        );
        if (result.rows.length === 0) {
          return res.status(409).json({ message: "This rejection can no longer be taken back. The intern can appeal it." });
        }
        const log = result.rows[0];
        await syncLivenessStrict(pool, log.student_id).catch((error) => console.error("LIVENESS LEVEL ERROR:", error));
        await createNotification({
          studentId: log.student_id,
          entity: { type: "attendance", id: Number(id) },
          title: "Time-in photo accepted after all",
          message: `Your supervisor took back the rejection of your time-in photo for ${log.date}. No new photo is needed.`,
          type: "attendance",
        }).catch((error) => console.error("UNDO PHOTO REJECTION NOTIFICATION ERROR:", error));
        return res.json({ message: "Rejection taken back. The intern has been told." });
      } catch (error) {
        console.error("UNDO PHOTO REJECTION ERROR:", error);
        return res.status(500).json({ message: "Failed to take the rejection back." });
      }
    }
  );

  app.post(
    "/api/attendance/:id/photo-redo",
    requireRole("student"),
    upload.single("image"),
    async (req, res) => {
      let uploadedFileName: string | undefined;
      try {
        const auth = (req as AuthedRequest).auth!;
        const id = String(req.params.id);
        if (!/^\d{1,15}$/.test(id)) return res.status(404).json({ message: "Attendance record not found." });
        const current = await pool.query<{ photo_redo_status: string | null; open: boolean; window_open: boolean }>(
          `SELECT photo_redo_status, (time_out IS NULL) AS open,
                (photo_redo_due_at IS NULL OR photo_redo_due_at > NOW()) AS window_open
         FROM attendance WHERE id = $1 AND student_id = $2`,
          [id, auth.id]
        );
        const log = current.rows[0];
        if (!log) return res.status(404).json({ message: "Attendance record not found." });
        if (log.photo_redo_status !== "required") {
          return res.status(409).json({ code: "REDO_NOT_REQUIRED", message: "A new photo is not needed for this log." });
        }
        if (!log.open || !log.window_open) {
          return res.status(409).json({ code: "REDO_CLOSED", message: "The time to retake the photo has passed. Talk to your supervisor, or appeal." });
        }
        if (!req.file || !["image/jpeg", "image/jpg", "image/png"].includes(req.file.mimetype)) {
          return res.status(400).json({ message: "Take the new photo with the camera check." });
        }
        // The stricter check, with a ticket of its own, spent once.
        const liveness = readLivenessReport(auth.id, req.body?.liveness_ticket, req.body?.liveness_report);
        if ("problem" in liveness) return res.status(400).json({ message: liveness.problem });
        if (liveness.report.level !== "strict") {
          return res.status(400).json({ code: "STRICT_CHECK_REQUIRED", message: "A retaken photo needs the stricter camera check. Start it again." });
        }
        const spent = await pool.query(
          `INSERT INTO liveness_ticket_uses (jti) VALUES ($1) ON CONFLICT (jti) DO NOTHING RETURNING jti`,
          [liveness.ticketId]
        );
        if (spent.rows.length === 0) {
          return res.status(409).json({ code: "LIVENESS_TICKET_USED", message: "This camera check was already used. Run it again." });
        }

        uploadedFileName = await savePrivateFile(req.file);
        const saved = await pool.query<{ student_name: string; supervisor_id: string | null; date: string }>(
          `UPDATE attendance a
         SET rejected_photo_path = COALESCE(a.rejected_photo_path, a.image_url),
             image_url = $3,
             capture_method = 'liveness',
             liveness_checks = $4::jsonb,
             photo_redo_status = 'submitted'
         FROM students s
         WHERE a.id = $1 AND a.student_id = $2 AND s.student_id = a.student_id
           AND a.photo_redo_status = 'required' AND a.time_out IS NULL
         RETURNING s.name AS student_name, s.supervisor_id, TO_CHAR(a.date, 'YYYY-MM-DD') AS date`,
          [id, auth.id, `/uploads/${uploadedFileName}`, JSON.stringify(liveness.report)]
        );
        if (saved.rows.length === 0) {
          await deletePrivateFile(uploadedFileName).catch(() => undefined);
          uploadedFileName = undefined;
          return res.status(409).json({ code: "REDO_CLOSED", message: "The time to retake the photo has passed. Talk to your supervisor, or appeal." });
        }
        uploadedFileName = undefined;
        if (saved.rows[0].supervisor_id) {
          await createNotification({
            supervisorId: saved.rows[0].supervisor_id,
            entity: { type: "attendance", id: Number(id) },
            title: "Time-in photo retaken",
            message: `${saved.rows[0].student_name} took a new time-in photo for ${saved.rows[0].date} with the stricter camera check. The log is back in your queue.`,
            type: "attendance",
          }).catch((error) => console.error("PHOTO REDO NOTIFICATION ERROR:", error));
        }
        // The act the notification asked for is done (Iteration 21).
        await markActed(pool, String(auth?.id), { entity: { type: "attendance", id: Number(id) }, titles: ["Retake your time-in photo soon"] });
        return res.json({ message: "New photo saved. Your supervisor will review it.", attendance: { id: Number(id), photo_redo_status: "submitted" } });
      } catch (error) {
        if (uploadedFileName) await deletePrivateFile(uploadedFileName).catch(() => undefined);
        console.error("PHOTO REDO ERROR:", error);
        return res.status(500).json({ message: "Failed to save the new photo." });
      }
    }
  );
}
