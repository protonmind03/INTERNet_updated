import { randomInt } from "node:crypto";
import type express from "express";
import type { Pool, PoolClient } from "pg";
import { PRIVACY_NOTICE, hasCurrentConsent } from "../services/privacy";
import { categoriesFor } from "../services/notificationPreferences";
import { grantRole, liveCoordinatorSql, type CoordinatorAudience, type GrantActor } from "../auth/grants";
import { auditVisibilitySql } from "../services/auditScope";
import { campusForCreate } from "../services/campuses";
import { companyIdByName, holdingText, placeSupervisor } from "../services/departments";
import { loadCatalogue, requiredHoursFor, requiredHoursProblem, resolvePlacement } from "../services/academics";
import { phClock, phSql, phToday } from "../services/phTime";
import { isWeighted, ojtGrade, readGrading, readOutcome, type GradedCriterion } from "../services/evaluationGrade";
import { readReleaseDay, released, scheduledLater } from "../services/taskRelease";
import { deleteKeeping } from "../services/removedRecords";
import { appliesTo, oneOff, syncItemWithDocument } from "../services/deliverables";
import { bindFilters, filterConditions, hasFilters, readStudentFilters, type StudentFilters } from "../services/studentScope";
import { coordinatorAlerts, programmeReport } from "../services/insights";
import { keptProjectionsFor, projectionsChanged } from "../services/projection";
import { staleDecision } from "../services/versions";
import { uploadQuota } from "../services/uploadQuota";
import { sameId, sqlSameId } from "../services/ids";
import { applyPlacement, companyRenamed, inTransaction, linkTypedStudents, lockTraineesOfCompany, moveSupervisorsTrainees, PlacementError, typedCompanyProblem } from "../services/placementService";
import { markActed } from "../services/notificationKinds";
import { currentScope, scopeCondition } from "../services/coordinatorScope";
import { blockScopeSql, companyScopeSql, placementInScope, seesEveryone, sharedRecordsScope, supervisorScopeSql, traineeScopeSql } from "../auth/scope";
import { isSemester } from "../services/semesters";
import { companyProfileColumns, companyProfileSet, readCompanyProfile } from "../services/companyProfile";
import { FACT_COLUMNS, signingBlockers, signingRefusal, type SupervisorFacts } from "../services/profileCompleteness";
import { StaffIdError, campusOf, lockStaffIds, nextStaffId } from "../services/staffIds";

/*
|--------------------------------------------------------------------------
| EXTENSION ROUTES
|--------------------------------------------------------------------------
|
| Features added after the original build, kept out of server.ts so that
| file does not grow further:
|
|  - absence filing and review
|  - editing and cancelling tasks
|  - bulk student import
|  - announcements
|  - coordinator password resets
|  - replies on complaints
|
| server.ts passes in the pieces these routes share with the rest of the
| API (the database pool, the auth middleware, the notification writer).
|
*/

type Role = "student" | "supervisor" | "coordinator";
// Who a route may let in: Phase 1.6 and 1.7 add the OJT Director and the administrator.
type GuardRole = Role | "director" | "admin";

type AuthedRequest = express.Request & { auth?: { role: Role; id: string } };

type NotificationInput = {
  studentId?: string | null;
  supervisorId?: string | null;
  coordinatorId?: string | null;
  title: string;
  message: string;
  type?: string;
  /** The page to open; worked out by the server when left out. */
  link?: string;
  /** The record this is about, when there is one. */
  entity?: { type: string; id: string | number | null | undefined };
};

export type ExtensionDependencies = {
  pool: Pool;
  requireRole: (roles: GuardRole | GuardRole[]) => express.RequestHandler;
  requireCoordinator: express.RequestHandler;
  /** Phase 1.6: coordinators and the OJT Director; the office's decisions (server.ts). */
  requireStaff: express.RequestHandler;
  requireOffice: express.RequestHandler;
  createNotification: (notification: NotificationInput) => Promise<void>;
  notifyCoordinators: (about: CoordinatorAudience, notification: {
    title: string;
    message: string;
    type?: string;
    link?: string;
    entity?: { type: string; id: string | number | null | undefined };
  }) => Promise<void>;
  hashPassword: (plain: string) => Promise<string>;
  passwordPolicyError: (password: unknown) => string | null;
  loginAttemptKey: (role: string, identifier: unknown) => string;
  closeNotificationStreams: (account: { role: Role; id: string }) => void;
  upload: { single: (field: string) => express.RequestHandler };
  savePrivateFile: (file: Express.Multer.File) => Promise<string>;
  deletePrivateFile: (fileName: string) => Promise<void>;
};

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** How much a weekly journal's required parts must say, and the most any part may. */
const JOURNAL_MIN = 30;
const JOURNAL_MAX = 3000;

const JOURNAL_COLUMNS = `
  j.id, j.student_id, TO_CHAR(j.week_start, 'YYYY-MM-DD') AS week_start,
  j.activities, j.learnings, j.challenges, j.solutions, j.status, j.review_notes,
  j.submitted_at, j.updated_at, j.reviewed_at, j.version,
  (SELECT COUNT(*)::int FROM attachments px WHERE px.owner_type = 'journal' AND px.owner_id = j.id AND px.removed_at IS NULL) AS pictures
`;

/** "YYYY-MM-DD" a number of days from a given date. */
/** A day as people read it in a notification: "Wed, Oct 28, 2026" (sv10-26; it read "2026-10-28"). */
function dayWords(value: string | Date): string {
  // pg reads a DATE as that day's local midnight: its local parts are the day.
  const key =
    value instanceof Date
      ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`
      : String(value).slice(0, 10);
  if (!DATE_PATTERN.test(key)) return String(value);
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" }).format(new Date(`${key}T00:00:00Z`));
}

function shiftDate(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** A notification failure must never undo the action that caused it. */
async function quietly(label: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    console.error(`${label}:`, error);
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A starting password that satisfies the password policy. */
function generatePassword(): string {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnpqrstuvwxyz";
  const digits = "23456789";
  const all = upper + lower + digits;
  const pick = (alphabet: string) => alphabet[randomInt(alphabet.length)];
  const characters = [pick(upper), pick(lower), pick(digits)];
  while (characters.length < 14) characters.push(pick(all));
  // Shuffle so the guaranteed characters are not always first.
  for (let index = characters.length - 1; index > 0; index -= 1) {
    const other = randomInt(index + 1);
    [characters[index], characters[other]] = [characters[other], characters[index]];
  }
  return characters.join("");
}

export function registerExtensionRoutes(
  app: express.Express,
  deps: ExtensionDependencies
): void {
  const {
    pool,
    requireRole,
    requireCoordinator,
    requireStaff,
    requireOffice,
    createNotification,
    notifyCoordinators,
    hashPassword,
    passwordPolicyError,
    loginAttemptKey,
    closeNotificationStreams,
    upload,
    savePrivateFile,
    deletePrivateFile,
  } = deps;

  /** Removes a stored upload ("/uploads/name") without failing the request. */
  const discardUpload = (storedPath: string | null | undefined) =>
    storedPath
      ? quietly("REMOVE TASK ATTACHMENT ERROR", () =>
          deletePrivateFile(storedPath.replace(/^\/uploads\//, ""))
        )
      : Promise.resolve();

  /*
  |--------------------------------------------------------------------------
  | ABSENCES
  |--------------------------------------------------------------------------
  */

  const ABSENCE_COLUMNS = `
    a.id, a.student_id, TO_CHAR(a.date, 'YYYY-MM-DD') AS date, a.part, a.reason,
    a.status, a.review_notes, a.reviewed_at, a.created_at, a.version
  `;

  /** How each part of a day is named to people. */
  const PART_NAMES: Record<string, string> = { day: "", am: " (morning)", pm: " (afternoon)" };

  app.post("/api/absences", requireRole("student"), async (req, res) => {
    // Migration 066: a whole day, or the morning or afternoon alone.
    const part = req.body?.part === undefined || req.body?.part === null || req.body?.part === "" ? "day" : text(req.body.part);
    try {
      const auth = (req as AuthedRequest).auth!;
      const date = text(req.body?.date);
      const reason = text(req.body?.reason);
      if (!["day", "am", "pm"].includes(part)) {
        return res.status(400).json({ message: "An absence is for the whole day, the morning or the afternoon." });
      }

      if (!DATE_PATTERN.test(date) || Number.isNaN(Date.parse(date))) {
        return res.status(400).json({ message: "Choose the date of the absence." });
      }
      if (reason.length < 5) {
        return res.status(400).json({ message: "Give a reason for the absence." });
      }
      const today = phToday();
      if (date < shiftDate(today, -30) || date > shiftDate(today, 30)) {
        return res.status(400).json({
          message: "An absence can be filed up to 30 days back or 30 days ahead.",
        });
      }

      // A day with a log is not absent; only the half the log did not cover
      // can be (an afternoon-only log leaves the morning, a morning-only shift
      // the afternoon).
      const logged = await pool.query<{ session: string | null }>(
        `SELECT session FROM attendance WHERE student_id = $1 AND date = $2::date`,
        [auth.id, date]
      );
      const loggedSession = logged.rows[0]?.session ?? null;
      if (logged.rows.length > 0 && !((part === "am" && loggedSession === "pm") || (part === "pm" && loggedSession === "am"))) {
        return res.status(409).json({
          message: part === "day"
            ? "You have an attendance log for that day, so it is not an absence."
            : `You have an attendance log for that ${part === "am" ? "morning" : "afternoon"}, so it is not an absence.`,
        });
      }

      const result = await pool.query(
        `
        INSERT INTO absences AS a (student_id, date, reason, part)
        VALUES ($1, $2::date, $3, $4)
        RETURNING ${ABSENCE_COLUMNS}
        `,
        [auth.id, date, reason.slice(0, 1000), part]
      );

      await quietly("ABSENCE NOTIFICATION ERROR", async () => {
        const owner = await pool.query<{ name: string; supervisor_id: string | null }>(
          `SELECT name, supervisor_id FROM students WHERE student_id = $1`,
          [auth.id]
        );
        if (owner.rows[0]?.supervisor_id) {
          await createNotification({
            supervisorId: owner.rows[0].supervisor_id,
            title: "Absence filed for review",
            message: `${owner.rows[0].name} filed an absence for ${dayWords(date)}${PART_NAMES[part]}.`,
            type: "attendance",
            entity: { type: "absence", id: result.rows[0]?.id },
          });
        }
      });

      return res.status(201).json({ message: "Absence filed.", absence: result.rows[0] });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") {
        return res.status(409).json({
          message: part === "day"
            ? "You have already filed an absence for that day, or for part of it."
            : "You have already filed an absence for that part of the day, or for the whole day.",
        });
      }
      console.error("FILE ABSENCE ERROR:", error);
      return res.status(500).json({ message: "Failed to file the absence." });
    }
  });

  app.get(
    "/api/absences/student/:studentId",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth!;
        if (!sameId(auth.id, req.params.studentId)) {
          return res.status(403).json({ message: "You can only view your own absences." });
        }
        const result = await pool.query(
          `SELECT ${ABSENCE_COLUMNS} FROM absences a
           WHERE a.student_id = $1 ORDER BY a.date DESC`,
          [auth.id]
        );
        return res.json({ absences: result.rows });
      } catch (error) {
        console.error("GET STUDENT ABSENCES ERROR:", error);
        return res.status(500).json({ message: "Failed to load absences." });
      }
    }
  );

  app.delete("/api/absences/:id", requireRole("student"), async (req, res) => {
    try {
      if (!/^\d+$/.test(String(req.params.id))) {
        return res.status(404).json({ message: "Absence not found." });
      }
      const auth = (req as AuthedRequest).auth!;
      const result = await pool.query(
        deleteKeeping({
          table: "absences",
          alias: "a",
          where: `WHERE a.id = $1 AND a.student_id = $2 AND a.status = 'Pending'`,
          select: `a.id, TO_CHAR(a.date, 'YYYY-MM-DD') AS date`,
          actor: ["$3", "$4"],
        }),
        [req.params.id, auth.id, auth.role, auth.id]
      );
      if (result.rows.length === 0) {
        return res.status(404).json({
          message: "Only an absence that has not been reviewed can be withdrawn.",
        });
      }

      // Without this the supervisor's queue would keep a request that is gone.
      await quietly("ABSENCE WITHDRAWN NOTIFICATION ERROR", async () => {
        const owner = await pool.query<{ name: string; supervisor_id: string | null }>(
          `SELECT name, supervisor_id FROM students WHERE student_id = $1`,
          [auth.id]
        );
        if (owner.rows[0]?.supervisor_id) {
          await createNotification({
            supervisorId: owner.rows[0].supervisor_id,
            title: "Absence withdrawn",
            message: `${owner.rows[0].name} withdrew the absence filed for ${dayWords(result.rows[0].date)}. No decision is needed.`,
            type: "attendance",
          });
        }
      });
      projectionsChanged(pool, [String(auth.id)], "absence");
      return res.json({ message: "Absence withdrawn." });
    } catch (error) {
      console.error("WITHDRAW ABSENCE ERROR:", error);
      return res.status(500).json({ message: "Failed to withdraw the absence." });
    }
  });

  app.get("/api/absences/supervisor", requireRole("supervisor"), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      const result = await pool.query(
        `
        SELECT ${ABSENCE_COLUMNS}, s.name AS student_name
        FROM absences a
        INNER JOIN students s ON s.student_id = a.student_id
        WHERE s.supervisor_id = $1
          AND s.is_active = TRUE
        ORDER BY CASE WHEN a.status = 'Pending' THEN 0 ELSE 1 END, a.date DESC
        LIMIT 500
        `,
        [auth.id]
      );
      return res.json({ absences: result.rows });
    } catch (error) {
      console.error("GET SUPERVISOR ABSENCES ERROR:", error);
      return res.status(500).json({ message: "Failed to load absences." });
    }
  });

  app.get("/api/coordinator/absences", requireCoordinator, async (_req, res) => {
    try {
      const inScope = scopeCondition("a.student_id", 0); // Phase 1.6
      const result = await pool.query(
        `
        SELECT ${ABSENCE_COLUMNS}, s.name AS student_name, s.company,
               sup.name AS supervisor_name
        FROM absences a
        INNER JOIN students s ON s.student_id = a.student_id
        LEFT JOIN supervisors sup ON sup.supervisor_id = s.supervisor_id
        WHERE TRUE${inScope.sql}
        ORDER BY a.date DESC
        LIMIT 500
        `,
        inScope.values
      );
      return res.json({ absences: result.rows });
    } catch (error) {
      console.error("GET COORDINATOR ABSENCES ERROR:", error);
      return res.status(500).json({ message: "Failed to load absences." });
    }
  });

  app.patch(
    "/api/absences/:id/review",
    requireRole(["supervisor", "coordinator"]),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth!;
        const status = req.body?.status;
        const notes = text(req.body?.notes);
        if (!/^\d+$/.test(String(req.params.id))) {
          return res.status(404).json({ message: "Absence not found." });
        }
        // Iteration 12: decided by someone else since it was opened? Say so, with how it is now.
        const stale = await staleDecision(pool, "absence", String(req.params.id), req.body, auth);
        if (stale) return res.status(409).json(stale);

        // "Pending" withdraws a decision made by mistake.
        if (status !== "Excused" && status !== "Unexcused" && status !== "Pending") {
          return res.status(400).json({ message: "Status must be Excused, Unexcused, or Pending." });
        }
        if (status === "Unexcused" && !notes) {
          return res.status(400).json({
            message: "A reason is required when marking an absence unexcused.",
          });
        }

        const result = await pool.query(
          `
          UPDATE absences a
          SET status = $1::text,
              review_notes = CASE WHEN $1::text = 'Pending' THEN NULL ELSE $2::text END,
              reviewed_by = CASE WHEN $1::text = 'Pending' THEN NULL ELSE $4::text END,
              reviewed_at = CASE WHEN $1::text = 'Pending' THEN NULL ELSE NOW() END
          FROM students s
          WHERE a.id = $3
            AND s.student_id = a.student_id
            AND ($5::text = 'coordinator' OR s.supervisor_id = $4::text)
            -- A decision applies to a pending absence; an undo to a decided one.
            AND (($1::text = 'Pending') <> (a.status = 'Pending'))
          RETURNING ${ABSENCE_COLUMNS}
          `,
          [status, notes || null, req.params.id, auth.id, auth.role]
        );
        if (result.rows.length === 0) {
          const current = await pool.query(
            `SELECT 1 FROM absences a JOIN students s ON s.student_id = a.student_id
             WHERE a.id = $1 AND ($3::text = 'coordinator' OR s.supervisor_id = $2::text)`,
            [req.params.id, auth.id, auth.role]
          );
          if (current.rows.length > 0) {
            return res.status(409).json({
              message:
                status === "Pending"
                  ? "This absence is already waiting for review."
                  : "This absence was already reviewed.",
            });
          }
          return res.status(404).json({
            message: "Absence not found. The intern may have withdrawn it.",
          });
        }

        const absence = result.rows[0];
        projectionsChanged(pool, [String(absence.student_id)], "absence");
        await quietly("ABSENCE REVIEW NOTIFICATION ERROR", () =>
          createNotification({
            studentId: absence.student_id,
            entity: { type: "absence", id: absence.id },
            title:
              status === "Pending" ? "Absence back under review" : `Absence ${status.toLowerCase()}`,
            message:
              status === "Pending"
                ? `The decision on your absence for ${absence.date} was withdrawn. It is waiting to be reviewed again.`
                : `Your absence on ${absence.date} was marked ${status.toLowerCase()}.${
                    notes ? ` Note: ${notes}` : ""
                  }`,
            type: "attendance",
          })
        );

        return res.json({ message: "Absence reviewed.", absence });
      } catch (error) {
        console.error("REVIEW ABSENCE ERROR:", error);
        return res.status(500).json({ message: "Failed to review the absence." });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | EDIT / CANCEL A TASK (supervisor)
  |--------------------------------------------------------------------------
  |
  | Only a task the intern has not submitted yet can be changed or cancelled;
  | once work is handed in it is reviewed, not rewritten.
  |
  */

  app.put("/api/tasks/:id", requireRole("supervisor"), upload.single("attachment"), uploadQuota(pool, "task_file"), async (req, res) => {
    let newFileName: string | undefined;
    let saved = false;
    try {
      const auth = (req as AuthedRequest).auth!;
      const title = text(req.body?.title);
      const description = text(req.body?.description);
      const priority = req.body?.priority;
      const dueDate = text(req.body?.due_date);
      if (!/^\d+$/.test(String(req.params.id))) {
        return res.status(404).json({ message: "Task not found." });
      }

      if (!title) {
        return res.status(400).json({ message: "A task title is required." });
      }
      if (!["High", "Medium", "Low"].includes(priority)) {
        return res.status(400).json({ message: "Priority must be High, Medium, or Low." });
      }
      if (!DATE_PATTERN.test(dueDate) || Number.isNaN(Date.parse(dueDate))) {
        return res.status(400).json({ message: "Due date must be a valid date (YYYY-MM-DD)." });
      }
      if (dueDate < phToday()) {
        return res.status(400).json({ message: "The due date cannot be in the past." });
      }

      // A new file replaces the attachment; remove_attachment drops it.
      const removeAttachment =
        req.body?.remove_attachment === true || req.body?.remove_attachment === "true";
      const previous = await pool.query<{ attachment_file: string | null; release_day: string | null; scheduled: boolean }>(
        `SELECT attachment_file, TO_CHAR(available_from, 'YYYY-MM-DD') AS release_day,
                ${scheduledLater()} AS scheduled
         FROM tasks WHERE id = $1`,
        [req.params.id]
      );
      // The release day can be moved only while the intern has not been shown
      // the task. Not sent: it stays. Sent empty or as today: out today.
      const wasScheduled = previous.rows[0]?.scheduled === true;
      let releaseDay: string | null = null;
      if (wasScheduled) {
        const today = phToday();
        if (req.body?.available_from === undefined) {
          releaseDay = previous.rows[0].release_day;
          if (releaseDay && dueDate < releaseDay) {
            return res.status(400).json({ message: "The due date must be on or after the release date." });
          }
        } else {
          const release = readReleaseDay(req.body.available_from, today, dueDate);
          if ("problem" in release) return res.status(400).json({ message: release.problem });
          releaseDay = release.day ?? today;
        }
      }
      if (req.file) {
        newFileName = await savePrivateFile(req.file);
      }
      const attachmentMode = req.file ? "replace" : removeAttachment ? "remove" : "keep";

      const result = await pool.query(
        `
        UPDATE tasks t
        SET title = $1, description = $2, priority = $3, due_date = $4::date,
            available_from = CASE WHEN ${scheduledLater("t.")} AND $10::date IS NOT NULL
              THEN $10::date ELSE t.available_from END,
            attachment_file = CASE $7::text
              WHEN 'replace' THEN $8::text WHEN 'remove' THEN NULL ELSE t.attachment_file END,
            attachment_name = CASE $7::text
              WHEN 'replace' THEN $9::text WHEN 'remove' THEN NULL ELSE t.attachment_name END
        FROM students s
        WHERE t.id = $5
          AND s.student_id = t.student_id
          AND s.supervisor_id = $6
          AND t.status IN ('Pending', 'In Progress')
        RETURNING t.*
        `,
        [
          title.slice(0, 200),
          description || null,
          priority,
          dueDate,
          req.params.id,
          auth.id,
          attachmentMode,
          newFileName ? `/uploads/${newFileName}` : null,
          req.file ? req.file.originalname.slice(0, 200) : null,
          releaseDay,
        ]
      );
      if (result.rows.length === 0) {
        if (newFileName) await discardUpload(`/uploads/${newFileName}`);
        return res.status(404).json({
          message: "Only a task your intern has not submitted yet can be edited.",
        });
      }
      saved = true;
      if (attachmentMode !== "keep") {
        await discardUpload(previous.rows[0]?.attachment_file);
      }

      const task = result.rows[0];
      await quietly("TASK UPDATE NOTIFICATION ERROR", async () => {
        // A moved deadline needs fresh reminders.
        await pool.query(`DELETE FROM task_deadline_reminders WHERE task_id = $1`, [task.id]);
        // An intern who has not been shown the task yet is not told it changed.
        if (wasScheduled) return;
        await createNotification({
          studentId: String(task.student_id),
          entity: { type: "task", id: task?.id },
          title: "Task updated",
          message: `"${task.title}" was updated by your supervisor. It is due ${dueDate}.`,
          type: "task",
        });
      });

      return res.json({ message: "Task updated.", task });
    } catch (error) {
      if (newFileName && !saved) await discardUpload(`/uploads/${newFileName}`);
      console.error("UPDATE TASK ERROR:", error);
      return res.status(500).json({ message: "Failed to update the task." });
    }
  });

  app.delete("/api/tasks/:id", requireRole("supervisor"), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      if (!/^\d+$/.test(String(req.params.id))) {
        return res.status(404).json({ message: "Task not found." });
      }
      const result = await pool.query(
        deleteKeeping({
          table: "tasks",
          alias: "t",
          where: `
            USING students s
            WHERE t.id = $1
              AND s.student_id = t.student_id
              AND s.supervisor_id = $2
              AND t.status IN ('Pending', 'In Progress')`,
          select: `t.id, t.student_id, t.title, t.attachment_file, ${scheduledLater("t.")} AS scheduled`,
          actor: ["$3", "$4"],
        }),
        [req.params.id, auth.id, auth.role, auth.id]
      );
      if (result.rows.length === 0) {
        return res.status(404).json({
          message: "Only a task your intern has not submitted yet can be cancelled.",
        });
      }

      const task = result.rows[0];
      await discardUpload(task.attachment_file);
      await quietly("TASK CANCEL NOTIFICATION ERROR", async () => {
        await pool.query(`DELETE FROM task_deadline_reminders WHERE task_id = $1`, [task.id]);
        // Never shown to the intern, so there is nothing to tell them.
        if (task.scheduled) return;
        await createNotification({
          studentId: String(task.student_id),
          entity: { type: "task", id: task?.id },
          title: "Task cancelled",
          message: `"${task.title}" was cancelled by your supervisor. You no longer need to submit it.`,
          type: "task",
        });
      });

      return res.json({
        message: "Task cancelled.",
        task: { id: task.id, student_id: task.student_id, title: task.title },
      });
    } catch (error) {
      console.error("CANCEL TASK ERROR:", error);
      return res.status(500).json({ message: "Failed to cancel the task." });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | UNDO A REVIEW (supervisor)
  |--------------------------------------------------------------------------
  |
  | A task or document decision made by mistake can be taken back for a
  | short while, which returns the item to the review queue. After that the
  | intern has probably acted on it, so the decision stands.
  |
  */

  const UNDO_WINDOW = "15 minutes";

  app.post("/api/tasks/:id/review/undo", requireRole("supervisor"), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      if (!/^\d+$/.test(String(req.params.id))) {
        return res.status(404).json({ message: "Task not found." });
      }
      const result = await pool.query(
        `
        UPDATE tasks t
        SET status = 'Submitted', review_notes = NULL, review_rating = NULL, reviewed_at = NULL
        FROM students s
        WHERE t.id = $1
          AND s.student_id = t.student_id
          AND s.supervisor_id = $2
          AND t.status IN ('Reviewed', 'In Progress')
          AND t.submitted_at IS NOT NULL
          AND t.reviewed_at > NOW() - INTERVAL '${UNDO_WINDOW}'
        RETURNING t.id, t.student_id, t.title
        `,
        [req.params.id, auth.id]
      );
      if (result.rows.length === 0) {
        return res.status(409).json({
          message: "This review can no longer be undone.",
        });
      }
      const task = result.rows[0];
      await quietly("TASK UNDO NOTIFICATION ERROR", () =>
        createNotification({
          studentId: String(task.student_id),
          entity: { type: "task", id: task?.id },
          title: "Task back under review",
          message: `The review of "${task.title}" was withdrawn. It is waiting to be reviewed again.`,
          type: "task",
        })
      );
      return res.json({ message: "Review withdrawn." });
    } catch (error) {
      console.error("UNDO TASK REVIEW ERROR:", error);
      return res.status(500).json({ message: "Failed to undo the review." });
    }
  });

  // scope: the UPDATE reaches only the signed-in supervisor's interns (s.supervisor_id = $2); another's document changes nothing (homes.test.cjs).
  app.post("/api/documents/:id/review/undo", requireRole("supervisor"), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      if (!/^\d+$/.test(String(req.params.id))) {
        return res.status(404).json({ message: "Document not found." });
      }
      const result = await pool.query(
        `
        UPDATE documents d
        SET status = 'Pending', review_notes = NULL, reviewed_by_supervisor_id = NULL, reviewed_at = NULL
        FROM students s
        WHERE d.id = $1
          AND s.student_id = d.student_id
          AND s.supervisor_id = $2
          AND d.status IN ('Approved', 'Rejected')
          AND d.reviewed_at > NOW() - INTERVAL '${UNDO_WINDOW}'
          -- Not once the intern has uploaded a replacement for it.
          AND NOT EXISTS (
            SELECT 1 FROM documents newer
            WHERE newer.student_id = d.student_id
              AND newer.doc_type = d.doc_type
              AND newer.id > d.id
          )
        RETURNING d.id, d.student_id, d.doc_type
        `,
        [req.params.id, auth.id]
      );
      if (result.rows.length === 0) {
        return res.status(409).json({
          message: "This review can no longer be undone.",
        });
      }
      const document = result.rows[0];
      // One week of a weekly deliverable goes back to waiting with its file.
      await quietly("SYNC DELIVERABLE ITEM ERROR", () => syncItemWithDocument(pool, Number(document.id)));
      await quietly("DOCUMENT UNDO NOTIFICATION ERROR", () =>
        createNotification({
          studentId: String(document.student_id),
          entity: { type: "document", id: document?.id },
          title: "Document back under review",
          message: `The review of your ${document.doc_type} was withdrawn. It is waiting to be reviewed again.`,
          type: "document",
        })
      );
      return res.json({ message: "Review withdrawn." });
    } catch (error) {
      console.error("UNDO DOCUMENT REVIEW ERROR:", error);
      return res.status(500).json({ message: "Failed to undo the review." });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | AN INTERN'S SCHEDULE (supervisor)
  |--------------------------------------------------------------------------
  */

  app.get(
    "/api/supervisor/interns/:studentId/schedule",
    requireRole("supervisor"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth!;
        const assigned = await pool.query(
          `SELECT 1 FROM students WHERE student_id = $1 AND supervisor_id = $2`,
          [req.params.studentId, auth.id]
        );
        if (assigned.rows.length === 0) {
          return res.status(403).json({ message: "You can only view your own interns." });
        }
        const result = await pool.query(
          `
          SELECT id, COALESCE(week, 1)::int AS week, day, start_time, end_time,
                 TO_CHAR(lunch_start, 'HH24:MI') AS lunch_start, TO_CHAR(lunch_end, 'HH24:MI') AS lunch_end, focus, hours
          FROM ojt_schedule
          WHERE student_id = $1 AND is_active = TRUE
          ORDER BY COALESCE(week, 1), CASE day
            WHEN 'Monday' THEN 1 WHEN 'Tuesday' THEN 2 WHEN 'Wednesday' THEN 3
            WHEN 'Thursday' THEN 4 WHEN 'Friday' THEN 5 WHEN 'Saturday' THEN 6
            WHEN 'Sunday' THEN 7 ELSE 8 END
          `,
          [req.params.studentId]
        );
        return res.json({ schedule: result.rows });
      } catch (error) {
        console.error("GET INTERN SCHEDULE ERROR:", error);
        return res.status(500).json({ message: "Failed to load the schedule." });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | EDIT / REMOVE AN EVALUATION (its author only)
  |--------------------------------------------------------------------------
  */

  const evaluatorTypeOf = (role: Role) => (role === "coordinator" ? "teacher" : role);

  app.put(
    "/api/evaluations/:id",
    requireRole(["supervisor", "coordinator"]),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth!;
        const rating = Number(req.body?.rating);
        const category = text(req.body?.category);
        const comments = text(req.body?.comments);
        if (!/^\d+$/.test(String(req.params.id))) {
          return res.status(404).json({ message: "Evaluation not found." });
        }
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
          return res.status(400).json({ message: "Rating must be between 1 and 5." });
        }
        const result = await pool.query(
          `
          UPDATE evaluations
          SET rating = $1, comments = $2, category = COALESCE(NULLIF($3, ''), category)
          WHERE id = $4 AND evaluator_id = $5 AND evaluator_type = $6
          RETURNING id, student_id, category, rating
          `,
          [rating, comments || null, category, req.params.id, auth.id, evaluatorTypeOf(auth.role)]
        );
        if (result.rows.length === 0) {
          return res.status(404).json({ message: "You can only change an evaluation you wrote." });
        }
        await quietly("EVALUATION UPDATE NOTIFICATION ERROR", () =>
          createNotification({
            studentId: String(result.rows[0].student_id),
            title: "Evaluation updated",
            message: `Your ${result.rows[0].category} evaluation was updated.`,
            type: "evaluation",
          })
        );
        return res.json({ message: "Evaluation updated.", evaluation: result.rows[0] });
      } catch (error) {
        console.error("UPDATE EVALUATION ERROR:", error);
        return res.status(500).json({ message: "Failed to update the evaluation." });
      }
    }
  );

  app.delete(
    "/api/evaluations/:id",
    requireRole(["supervisor", "coordinator"]),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth!;
        if (!/^\d+$/.test(String(req.params.id))) {
          return res.status(404).json({ message: "Evaluation not found." });
        }
        const result = await pool.query(
          deleteKeeping({
            table: "evaluations",
            alias: "e",
            where: `WHERE e.id = $1 AND e.evaluator_id = $2 AND e.evaluator_type = $3`,
            select: `e.id, e.student_id, e.category, e.rating`,
            actor: ["$4", "$5"],
          }),
          [req.params.id, auth.id, evaluatorTypeOf(auth.role), auth.role, auth.id]
        );
        if (result.rows.length === 0) {
          return res.status(404).json({ message: "You can only remove an evaluation you wrote." });
        }
        return res.json({ message: "Evaluation removed.", evaluation: result.rows[0] });
      } catch (error) {
        console.error("DELETE EVALUATION ERROR:", error);
        return res.status(500).json({ message: "Failed to remove the evaluation." });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | BULK STUDENT IMPORT (coordinator)
  |--------------------------------------------------------------------------
  |
  | Each row is created on its own, so one bad row does not block the rest;
  | the response says what happened to every row. A row without a password
  | is given a generated one, returned once so the coordinator can hand it
  | out. Every imported student must set their own password at first login.
  |
  | `dry_run: true` runs every check, including whether the ID or email is
  | already taken, and creates nothing: the coordinator sees what would
  | happen to each row before anything is written.
  |
  | A row may place the student with four optional columns: college,
  | program, major, block. A program is found by its name or short code, a
  | block by its name ("BSIT 4A"). A row that names a college, major or
  | block that does not fit is refused with the reason. A program that is
  | not one of the listed ones, on a row with none of the other three, is
  | kept as text, as it always was, and the row says so.
  |
  */

  const MAX_IMPORT_ROWS = 200;

  app.post("/api/coordinator/students/import", requireCoordinator, async (req, res) => {
    const rows: unknown[] = Array.isArray(req.body?.students) ? req.body.students : [];
    if (rows.length === 0) {
      return res.status(400).json({ message: "The file has no students to import." });
    }
    if (rows.length > MAX_IMPORT_ROWS) {
      return res.status(400).json({
        message: `Import at most ${MAX_IMPORT_ROWS} students at a time.`,
      });
    }

    const coordinatorId = (req as AuthedRequest).auth?.id || null;
    const dryRun = req.body?.dry_run === true;
    const seenIds = new Set<string>();
    const seenEmails = new Set<string>();
    // Only an active supervisor inside the coordinator's scope can be given interns (one outside
    // answers as one that does not exist: Plan B final review I4).
    const supervisorsInScope = supervisorScopeSql(currentScope(), "sup", 0);
    const supervisors = await pool.query<{ supervisor_id: string; name: string }>(
      `SELECT sup.supervisor_id, sup.name FROM supervisors sup WHERE sup.is_active = TRUE AND ${supervisorsInScope.sql}`,
      supervisorsInScope.values
    );
    const knownSupervisors = new Map(
      supervisors.rows.map((row) => [row.supervisor_id, row.name])
    );
    // Students are imported onto a campus of the acting coordinator's grants (services/campuses.ts).
    const campusId = await campusForCreate(pool, currentScope(), req.body?.campus_id);
    const catalogue = await loadCatalogue(pool, campusId);

    const results: {
      row: number;
      student_id: string;
      name: string;
      status: "created" | "ok" | "error";
      message: string;
      password?: string;
    }[] = [];

    for (const [index, raw] of rows.entries()) {
      const entry = (raw || {}) as Record<string, unknown>;
      const studentId = text(entry.student_id);
      const name = text(entry.name);
      const email = text(entry.email).toLowerCase();
      const supervisorId = text(entry.supervisor_id);
      // Empty: the program's hours once the row is placed (migration 077), then 180.
      const hoursIssue = requiredHoursProblem(entry.required_hours);
      const fail = (message: string) =>
        results.push({ row: index + 1, student_id: studentId, name, status: "error", message });

      if (!studentId || !name || !email) {
        fail("Student ID, name and email are all required.");
        continue;
      }
      if (!EMAIL_PATTERN.test(email)) {
        fail("The email address is not valid.");
        continue;
      }
      if (hoursIssue) {
        fail(hoursIssue);
        continue;
      }
      if (supervisorId && !knownSupervisors.has(supervisorId)) {
        fail(`No active supervisor has the ID "${supervisorId}".`);
        continue;
      }
      const placement = resolvePlacement(catalogue, {
        college: text(entry.college),
        program: text(entry.program),
        major: text(entry.major),
        block: text(entry.block),
      });
      if ("problem" in placement) {
        fail(placement.problem);
        continue;
      }
      // The trainee lands inside the coordinator's grant (final review I4), before anything is written.
      if (!(await placementInScope(pool, currentScope(), { campusId, programId: placement.program_id, blockId: placement.block_id }))) {
        fail(placement.program_id === null ? "Choose one of your programs." : "That program does not exist.");
        continue;
      }
      const companyIssue = await typedCompanyProblem(pool, currentScope(), entry.company);
      if (companyIssue) {
        fail(companyIssue);
        continue;
      }
      const placementNote = placement.note ? ` ${placement.note}` : "";

      const supplied = typeof entry.password === "string" ? entry.password : "";
      const password = supplied || generatePassword();
      const policyError = passwordPolicyError(password);
      if (policyError) {
        fail(`Password: ${policyError}`);
        continue;
      }
      if (seenIds.has(studentId.toLowerCase()) || seenEmails.has(email)) {
        fail("This student ID or email is in the file more than once.");
        continue;
      }
      seenIds.add(studentId.toLowerCase());
      seenEmails.add(email);

      if (dryRun) {
        const taken = await pool.query(
          `SELECT 1 FROM students WHERE student_id = $1 OR LOWER(email) = $2`,
          [studentId, email]
        );
        if (taken.rows.length > 0) fail("A student with that ID or email already exists.");
        else {
          results.push({ row: index + 1, student_id: studentId, name, status: "ok", message: `Ready to import.${placementNote}` });
        }
        continue;
      }

      try {
        // Phase 1.3: each row is placed only at an approved company with a free slot;
        // Plan B Task 8: the placement is a deployment (services/placementService.ts).
        const hashed = await hashPassword(password);
        await inTransaction(pool, async (db) => {
          await db.query(
            `
            INSERT INTO students
              (student_id, email, password, name, program,
               required_hours, is_active, coordinator_id, must_change_password,
               program_id, major_id, block_id, campus_id)
            VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7, TRUE, $8, $9, $10, $11)
            `,
            [
              studentId,
              email,
              hashed,
              name,
              placement.program_text,
              requiredHoursFor(catalogue, entry.required_hours, placement.program_id),
              coordinatorId,
              placement.program_id,
              placement.major_id,
              placement.block_id,
              campusId,
            ]
          );
          await applyPlacement(db, {
            studentId,
            company: text(entry.company) || null,
            supervisorId: supervisorId || null,
            visibleTo: currentScope(),
            actor: { id: String(coordinatorId ?? "") },
          });
        });
        results.push({
          row: index + 1,
          student_id: studentId,
          name,
          status: "created",
          message: `Created.${placementNote}`,
          password,
        });

        await quietly("IMPORT NOTIFICATION ERROR", async () => {
          await createNotification({
            studentId,
            title: "Welcome to INTERNet",
            message: `Your OJT account has been created. You can now log in as ${email}.`,
            type: "info",
          });
          if (supervisorId) {
            await createNotification({
              supervisorId,
              title: "New intern assigned",
              message: `${name} has been assigned to you by the OJT coordinator.`,
              type: "info",
              entity: { type: "student", id: studentId },
            });
          }
        });
      } catch (error) {
        if (error instanceof PlacementError) {
          fail(error.message);
        } else if ((error as { code?: string }).code === "23505") {
          fail("A student with that ID or email already exists.");
        } else {
          console.error("IMPORT STUDENT ERROR:", error);
          fail("This student could not be saved.");
        }
      }
    }

    if (dryRun) {
      const ready = results.filter((result) => result.status === "ok").length;
      return res.json({
        dry_run: true,
        message: `${ready} of ${rows.length} students can be imported.`,
        ready,
        failed: rows.length - ready,
        results,
      });
    }
    const created = results.filter((result) => result.status === "created").length;
    return res.status(created > 0 ? 201 : 400).json({
      message: `${created} of ${rows.length} students imported.`,
      created,
      failed: rows.length - created,
      results,
    });
  });


  /*
  |--------------------------------------------------------------------------
  | BULK SUPERVISOR IMPORT (coordinator)
  |--------------------------------------------------------------------------
  |
  | The same as the student import above: each row stands by itself, the
  | answer says what happened to every row, a row with no password is given
  | a generated one (returned once), and every imported supervisor must set
  | their own at first sign-in. `dry_run: true` checks the file and creates
  | nothing.
  |
  */

  app.post("/api/coordinator/supervisors/import", requireCoordinator, async (req, res) => {
    const rows: unknown[] = Array.isArray(req.body?.supervisors) ? req.body.supervisors : [];
    if (rows.length === 0) {
      return res.status(400).json({ message: "The file has no supervisors to import." });
    }
    if (rows.length > MAX_IMPORT_ROWS) {
      return res.status(400).json({
        message: `Import at most ${MAX_IMPORT_ROWS} supervisors at a time.`,
      });
    }
    const dryRun = req.body?.dry_run === true;
    const seenIds = new Set<string>();
    const seenEmails = new Set<string>();

    const results: {
      row: number;
      supervisor_id: string;
      name: string;
      status: "created" | "ok" | "error";
      message: string;
      password?: string;
    }[] = [];

    for (const [index, raw] of rows.entries()) {
      const entry = (raw || {}) as Record<string, unknown>;
      const supervisorId = text(entry.supervisor_id);
      const name = text(entry.name);
      const email = text(entry.email).toLowerCase();
      const fail = (message: string) =>
        results.push({ row: index + 1, supervisor_id: supervisorId, name, status: "error", message });

      if (!supervisorId || !name || !email) {
        fail("Supervisor ID, name and email are all required.");
        continue;
      }
      if (supervisorId.length > 50) {
        fail("The supervisor ID is longer than 50 characters.");
        continue;
      }
      if (!EMAIL_PATTERN.test(email)) {
        fail("The email address is not valid.");
        continue;
      }
      const supplied = typeof entry.password === "string" ? entry.password : "";
      const password = supplied || generatePassword();
      const policyError = passwordPolicyError(password);
      if (policyError) {
        fail(`Password: ${policyError}`);
        continue;
      }
      if (seenIds.has(supervisorId.toLowerCase()) || seenEmails.has(email)) {
        fail("This supervisor ID or email is in the file more than once.");
        continue;
      }
      seenIds.add(supervisorId.toLowerCase());
      seenEmails.add(email);

      if (dryRun) {
        const taken = await pool.query(
          `SELECT 1 FROM supervisors WHERE supervisor_id = $1 OR LOWER(email) = $2`,
          [supervisorId, email]
        );
        if (taken.rows.length > 0) fail("A supervisor with that ID or email already exists.");
        else {
          results.push({ row: index + 1, supervisor_id: supervisorId, name, status: "ok", message: "Ready to import." });
        }
        continue;
      }

      try {
        // Plan B Task 7: the department text is matched to one of the company's
        // (case aside), else "Unassigned"; an import never makes a department.
        const importCompanyId = await companyIdByName(pool, entry.company);
        const departmentId = await placeSupervisor(pool, importCompanyId, { name: entry.department });
        // No such company yet: the typed text is kept until it exists.
        const held = holdingText(importCompanyId, entry.department);
        await pool.query(
          `
          INSERT INTO supervisors
            (supervisor_id, email, password, name, company, department_id, legacy_department, is_active, must_change_password)
          VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, TRUE)
          `,
          [
            supervisorId,
            email,
            await hashPassword(password),
            name,
            text(entry.company) || null,
            departmentId,
            held,
          ]
        );
        results.push({
          row: index + 1,
          supervisor_id: supervisorId,
          name,
          status: "created",
          message: "Created.",
          password,
        });
      } catch (error) {
        if ((error as { code?: string }).code === "23505") {
          fail("A supervisor with that ID or email already exists.");
        } else {
          console.error("IMPORT SUPERVISOR ERROR:", error);
          fail("This supervisor could not be saved.");
        }
      }
    }

    if (dryRun) {
      const ready = results.filter((result) => result.status === "ok").length;
      return res.json({
        dry_run: true,
        message: `${ready} of ${rows.length} supervisors can be imported.`,
        ready,
        failed: rows.length - ready,
        results,
      });
    }
    const created = results.filter((result) => result.status === "created").length;
    return res.status(created > 0 ? 201 : 400).json({
      message: `${created} of ${rows.length} supervisors imported.`,
      created,
      failed: rows.length - created,
      results,
    });
  });
  /*
  |--------------------------------------------------------------------------
  | ANNOUNCEMENTS (coordinator)
  |--------------------------------------------------------------------------
  */

  app.get("/api/coordinator/announcements", requireCoordinator, async (_req, res) => {
    try {
      const result = await pool.query(
        `SELECT a.id, a.title, a.message, a.audience, a.company, a.recipients, a.created_at,
                (SELECT COUNT(*)::int FROM announcement_reads r WHERE r.announcement_id = a.id) AS read_count
         FROM announcements a ORDER BY a.created_at DESC LIMIT 100`
      );
      return res.json({ announcements: result.rows });
    } catch (error) {
      console.error("GET ANNOUNCEMENTS ERROR:", error);
      return res.status(500).json({ message: "Failed to load announcements." });
    }
  });

  app.post("/api/coordinator/announcements", requireCoordinator, async (req, res) => {
    try {
      const title = text(req.body?.title);
      const message = text(req.body?.message);
      const audience = req.body?.audience;

      if (title.length < 3 || title.length > 120) {
        return res.status(400).json({ message: "Give the announcement a title (3 to 120 characters)." });
      }
      if (message.length < 5 || message.length > 2000) {
        return res.status(400).json({ message: "Write the announcement (5 to 2000 characters)." });
      }
      if (!["students", "supervisors", "everyone"].includes(audience)) {
        return res.status(400).json({ message: "Choose who the announcement is for." });
      }

      // An optional company narrows the audience to that host company.
      const company = text(req.body?.company) || null;
      // Plan B Task 4: never past the sender's scope (auth/scope.ts). The
      // audience builder of Plan C replaces this.
      const scope = currentScope();
      const studentsInScope = traineeScopeSql(scope, "s", 1);
      const supervisorsInScope = supervisorScopeSql(scope, "sup", 1);

      const [students, supervisors] = await Promise.all([
        audience === "supervisors"
          ? Promise.resolve({ rows: [] as { student_id: string }[] })
          : pool.query<{ student_id: string }>(
              `SELECT s.student_id FROM students s
               WHERE s.is_active = TRUE AND ($1::text IS NULL OR s.company = $1::text) AND ${studentsInScope.sql}`,
              [company, ...studentsInScope.values]
            ),
        audience === "students"
          ? Promise.resolve({ rows: [] as { supervisor_id: string }[] })
          : pool.query<{ supervisor_id: string }>(
              `SELECT sup.supervisor_id FROM supervisors sup
               WHERE sup.is_active = TRUE AND ($1::text IS NULL OR sup.company = $1::text) AND ${supervisorsInScope.sql}`,
              [company, ...supervisorsInScope.values]
            ),
      ]);
      const recipients = students.rows.length + supervisors.rows.length;
      if (recipients === 0) {
        return res.status(409).json({
          message: "There is nobody active in that group to send it to.",
        });
      }

      const saved = await pool.query(
        `
        INSERT INTO announcements (title, message, audience, created_by, recipients, company)
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING id, title, message, audience, company, recipients, created_at
        `,
        [title, message, audience, (req as AuthedRequest).auth?.id || null, recipients, company]
      );

      await quietly("ANNOUNCEMENT DELIVERY ERROR", () =>
        Promise.all([
          ...students.rows.map((row) =>
            createNotification({
              studentId: String(row.student_id),
              title: `Announcement: ${title}`,
              message,
              type: "announcement",
            })
          ),
          ...supervisors.rows.map((row) =>
            createNotification({
              supervisorId: String(row.supervisor_id),
              title: `Announcement: ${title}`,
              message,
              type: "announcement",
            })
          ),
        ])
      );

      return res.status(201).json({
        message: `Announcement sent to ${recipients} ${recipients === 1 ? "person" : "people"}.`,
        announcement: saved.rows[0],
      });
    } catch (error) {
      console.error("SEND ANNOUNCEMENT ERROR:", error);
      return res.status(500).json({ message: "Failed to send the announcement." });
    }
  });

  app.get("/api/coordinator/companies", requireCoordinator, async (_req, res) => {
    try {
      // Plan B Task 4: the names on the students and supervisors inside the scope.
      const scope = currentScope();
      const studentsInScope = traineeScopeSql(scope, "s", 0);
      const supervisorsInScope = supervisorScopeSql(scope, "sup", studentsInScope.values.length);
      const result = await pool.query<{ company: string }>(
        `
        SELECT s.company FROM students s
        WHERE s.is_active = TRUE AND s.company IS NOT NULL AND s.company <> '' AND ${studentsInScope.sql}
        UNION
        SELECT sup.company FROM supervisors sup
        WHERE sup.is_active = TRUE AND sup.company IS NOT NULL AND sup.company <> '' AND ${supervisorsInScope.sql}
        ORDER BY company
        `,
        [...studentsInScope.values, ...supervisorsInScope.values]
      );
      return res.json({ companies: result.rows.map((row) => row.company) });
    } catch (error) {
      console.error("GET COMPANIES ERROR:", error);
      return res.status(500).json({ message: "Failed to load companies." });
    }
  });

  // Withdrawing removes the announcement and the notification each person got.
  app.delete("/api/coordinator/announcements/:id", requireCoordinator, async (req, res) => {
    try {
      if (!/^\d+$/.test(String(req.params.id))) {
        return res.status(404).json({ message: "Announcement not found." });
      }
      const auth = (req as AuthedRequest).auth!;
      const removed = await pool.query<{ title: string; message: string }>(
        deleteKeeping({
          table: "announcements",
          alias: "a",
          where: `WHERE a.id = $1`,
          select: `a.title, a.message`,
          actor: ["$2", "$3"],
        }),
        [req.params.id, auth.role, auth.id]
      );
      if (removed.rows.length === 0) {
        return res.status(404).json({ message: "Announcement not found." });
      }
      await quietly("REMOVE ANNOUNCEMENT READS ERROR", () =>
        pool.query(`DELETE FROM announcement_reads WHERE announcement_id = $1`, [req.params.id])
      );
      const notices = await pool.query(
        `DELETE FROM notifications
         WHERE type = 'announcement' AND title = $1 AND message = $2`,
        [`Announcement: ${removed.rows[0].title}`, removed.rows[0].message]
      );
      return res.json({
        message: "Announcement withdrawn.",
        removedNotifications: notices.rowCount || 0,
      });
    } catch (error) {
      console.error("WITHDRAW ANNOUNCEMENT ERROR:", error);
      return res.status(500).json({ message: "Failed to withdraw the announcement." });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | SETTLE A REJECTED ATTENDANCE LOG (coordinator)
  |--------------------------------------------------------------------------
  |
  | A rejection that was correct needs no further action. Settling it keeps
  | the log rejected and takes it off the list of flagged logs.
  |
  */

  app.post(
    "/api/coordinator/attendance/:id/acknowledge",
    requireCoordinator,
    async (req, res) => {
      try {
        if (!/^\d+$/.test(String(req.params.id))) {
          return res.status(404).json({ message: "Attendance record not found." });
        }
        const result = await pool.query(
          `UPDATE attendance SET flag_acknowledged_at = NOW()
           WHERE id = $1 AND status = 'Rejected' AND flag_acknowledged_at IS NULL
           RETURNING id`,
          [req.params.id]
        );
        if (result.rows.length === 0) {
          return res.status(409).json({
            message: "Only a rejected log that is still flagged can be settled.",
          });
        }
        return res.json({ message: "Rejection kept. The log is no longer flagged." });
      } catch (error) {
        console.error("ACKNOWLEDGE REJECTION ERROR:", error);
        return res.status(500).json({ message: "Failed to settle the log." });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | MOVE ALL OF A SUPERVISOR'S INTERNS (coordinator)
  |--------------------------------------------------------------------------
  */

  app.post(
    "/api/coordinator/supervisors/:supervisorId/reassign",
    requireCoordinator,
    async (req, res) => {
      try {
        const from = String(req.params.supervisorId);
        const to = text(req.body?.to);
        if (!to || to === from) {
          return res.status(400).json({ message: "Choose a different supervisor to move them to." });
        }
        // Plan B Task 4: the new supervisor must be inside the scope too; one
        // outside it is refused exactly as a missing one.
        const scope = currentScope();
        const targetInScope = supervisorScopeSql(scope, "sup", 1);
        const target = await pool.query<{ name: string; company: string | null; is_active: boolean }>(
          `SELECT sup.name, sup.company, sup.is_active FROM supervisors sup
           WHERE sup.supervisor_id = $1 AND ${targetInScope.sql}`,
          [to, ...targetInScope.values]
        );
        if (target.rows.length === 0 || !target.rows[0].is_active) {
          return res.status(400).json({ message: "Choose an active supervisor to move them to." });
        }
        // Only the interns inside the scope move. None (a supervisor missing,
        // outside the scope, or with no active intern in it): one 404, so
        // which of these it was is not told.
        // Plan B Task 8: each one's deployment gets the new supervisor, with a
        // history row (services/placementService.ts).
        const internsInScope = traineeScopeSql(scope, "s", 1);
        const moved = await inTransaction(pool, async (db) => {
          const interns = await db.query<{ student_id: string; name: string }>(
            `SELECT s.student_id, s.name FROM students s
             WHERE s.supervisor_id = $1 AND s.is_active = TRUE AND ${internsInScope.sql}
             ORDER BY s.student_id`,
            [from, ...internsInScope.values]
          );
          const done = new Set(
            await moveSupervisorsTrainees(db, {
              studentIds: interns.rows.map((row) => row.student_id),
              from,
              to,
              actor: { id: String((req as AuthedRequest).auth?.id ?? "") },
            })
          );
          return { rows: interns.rows.filter((row) => done.has(row.student_id)) };
        });
        if (moved.rows.length === 0) {
          return res.status(404).json({ message: "That supervisor has no active interns of yours to move." });
        }

        const names = moved.rows.map((row) => row.name).join(", ");
        const count = moved.rows.length;
        await quietly("REASSIGN NOTIFICATION ERROR", () =>
          Promise.all([
            createNotification({
              supervisorId: to,
              title: count === 1 ? "New intern assigned" : "New interns assigned",
              message: `${names} ${count === 1 ? "has" : "have"} been assigned to you by the OJT coordinator.`,
              type: "info",
            }),
            createNotification({
              supervisorId: from,
              title: count === 1 ? "Intern reassigned" : "Interns reassigned",
              message: `${names} ${count === 1 ? "is" : "are"} no longer assigned to you.`,
              type: "info",
            }),
            ...moved.rows.map((row) =>
              createNotification({
                studentId: String(row.student_id),
                title: "Supervisor assigned",
                message: `${target.rows[0].name}${
                  target.rows[0].company ? ` of ${target.rows[0].company}` : ""
                } is now your OJT supervisor.`,
                type: "info",
              })
            ),
          ])
        );

        return res.json({
          message: `${count} ${count === 1 ? "intern" : "interns"} moved to ${target.rows[0].name}.`,
          moved: count,
        });
      } catch (error) {
        console.error("REASSIGN INTERNS ERROR:", error);
        return res.status(500).json({ message: "Failed to move the interns." });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | ONE STUDENT'S FULL RECORD (coordinator)
  |--------------------------------------------------------------------------
  */

  app.get(
    "/api/coordinator/students/:studentId/overview",
    requireCoordinator,
    async (req, res) => {
      try {
        const id = String(req.params.studentId);
        const student = await pool.query(
          `
          SELECT s.student_id, s.name, s.email, s.program, s.company, s.required_hours,
                 COALESCE(s.schedule_weeks, 1)::int AS schedule_weeks, TO_CHAR(s.schedule_anchor, 'YYYY-MM-DD') AS schedule_anchor,
                 s.is_active, s.completed_at, s.completion_requested_at, s.supervisor_id,
                 s.completion_approved_at, s.completion_approved_by_name, s.completion_returned_at, s.completion_return_note,
                 s.phone, s.emergency_contact_name, s.emergency_contact_phone,
                 sup.name AS supervisor_name,
                 COALESCE(sup.is_active, FALSE) AS supervisor_active,
                 COALESCE((
                   SELECT SUM(a.hours) FROM attendance a
                   WHERE a.student_id = s.student_id AND a.status = 'Verified'
                 ), 0) AS hours_rendered
          FROM students s
          LEFT JOIN supervisors sup ON sup.supervisor_id = s.supervisor_id
          WHERE s.student_id = $1
          `,
          [id]
        );
        if (student.rows.length === 0) {
          return res.status(404).json({ message: "Student not found." });
        }

        const [attendance, tasks, documents, evaluations, absences, schedule, journals] = await Promise.all([
          pool.query(
            `SELECT id, TO_CHAR(date, 'YYYY-MM-DD') AS date, time_in, break_time, break_end_time,
                    time_out, hours, note, status,
                    -- A rejected time-in photo is told in the reviewer note the
                    -- record already shows (the frozen record files are not edited).
                    NULLIF(CONCAT_WS(' ',
                      review_notes,
                      CASE WHEN photo_rejected_at IS NOT NULL THEN
                        'Time-in photo rejected: ' || photo_rejection_reason ||
                        CASE photo_redo_status
                          WHEN 'submitted' THEN ' A new photo was taken.'
                          WHEN 'missed' THEN ' No new photo was taken in time.'
                          WHEN 'required' THEN ' A new photo is due.'
                          ELSE '' END
                      END), '') AS review_notes,
                    correction_note,
                    accomplishments, recorded_offline,
                    (offline_time_in_request IS NOT NULL) AS offline_time_in,
                    (SELECT COUNT(*)::int FROM attachments px WHERE px.owner_type = 'attendance' AND px.owner_id = attendance.id AND px.removed_at IS NULL) AS pictures,
                    (SELECT COALESCE(JSON_AGG(JSON_BUILD_OBJECT('id', wt.id, 'title', wt.title) ORDER BY wt.id), '[]'::json)
               FROM attendance_tasks wx JOIN tasks wt ON wt.id = wx.task_id
              WHERE wx.attendance_id = attendance.id) AS tasks
             FROM attendance WHERE student_id = $1
             ORDER BY date DESC, id DESC LIMIT 1000`,
            [id]
          ),
          pool.query(
            `SELECT id, title, description, priority, status, due_date, assigned_by,
                    submitted_at, review_notes, review_rating, reviewed_at
             FROM tasks WHERE student_id = $1 ORDER BY due_date DESC NULLS LAST, id DESC`,
            [id]
          ),
          pool.query(
            `SELECT id, doc_type, original_filename, size_bytes, status, review_notes,
                    uploaded_at, reviewed_at, version
             FROM documents WHERE student_id = $1 ORDER BY uploaded_at DESC, id DESC`,
            [id]
          ),
          pool.query(
            `SELECT id, evaluator_type, evaluator_name, category, rating, comments, created_at
             FROM evaluations WHERE student_id = $1 ORDER BY created_at DESC`,
            [id]
          ),
          pool.query(
            `SELECT ${ABSENCE_COLUMNS} FROM absences a WHERE a.student_id = $1 ORDER BY a.date DESC`,
            [id]
          ),
          pool.query(
            // Every row with its week; the record reads the pattern (student.schedule_weeks/anchor).
            `SELECT o.id, COALESCE(o.week, 1)::int AS week, o.day, TO_CHAR(o.start_time, 'HH24:MI') AS start_time,
                    TO_CHAR(o.end_time, 'HH24:MI') AS end_time, o.focus, o.hours
             FROM ojt_schedule o
             WHERE o.student_id = $1 AND o.is_active = TRUE
             ORDER BY COALESCE(o.week, 1), CASE o.day
               WHEN 'Monday' THEN 1 WHEN 'Tuesday' THEN 2 WHEN 'Wednesday' THEN 3
               WHEN 'Thursday' THEN 4 WHEN 'Friday' THEN 5 WHEN 'Saturday' THEN 6
               WHEN 'Sunday' THEN 7 ELSE 8 END`,
            [id]
          ),
          pool.query(
            `SELECT ${JOURNAL_COLUMNS} FROM journals j WHERE j.student_id = $1
             ORDER BY j.week_start DESC LIMIT 200`,
            [id]
          ),
        ]);

        const row = student.rows[0];
        return res.json({
          student: { ...row, hours_rendered: Number(row.hours_rendered) },
          attendance: attendance.rows,
          tasks: tasks.rows,
          documents: documents.rows,
          evaluations: evaluations.rows,
          absences: absences.rows,
          schedule: schedule.rows,
          journals: journals.rows,
        });
      } catch (error) {
        console.error("STUDENT OVERVIEW ERROR:", error);
        return res.status(500).json({ message: "Failed to load the student's record." });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | PASSWORD RESET BY THE COORDINATOR
  |--------------------------------------------------------------------------
  |
  | For a user who is locked out and cannot receive the reset email. The
  | coordinator sets a temporary password; the user must replace it at their
  | next login, every existing session is ended, and any login lockout on
  | the account is lifted.
  |
  */

  const resettable = {
    students: { role: "student" as const, table: "students", idColumn: "student_id" },
    supervisors: { role: "supervisor" as const, table: "supervisors", idColumn: "supervisor_id" },
    coordinators: { role: "coordinator" as const, table: "coordinators", idColumn: "coordinator_id" },
  };

  app.post(
    "/api/coordinator/:kind/:id/reset-password",
    requireStaff,
    async (req, res, next) => {
      const target = resettable[req.params.kind as keyof typeof resettable];
      if (!target) return next();
      // Phase 1.6: the OJT Director resets coordinators only; the coordinators
      // reset students and supervisors, and each other until a Director exists.
      const actor = (req as AuthedRequest).auth?.role as string | undefined;
      if (actor === "director" && target.role !== "coordinator") {
        return res.status(403).json({ message: "Students' and supervisors' passwords are reset by their OJT coordinator." });
      }
      if (actor === "coordinator" && target.role === "coordinator") {
        const director = await pool.query(`SELECT 1 FROM directors WHERE is_active = TRUE LIMIT 1`);
        if (director.rows.length > 0) {
          return res.status(403).json({ code: "DIRECTOR_MANAGES", message: "The OJT Director manages this now. Ask them to change it." });
        }
      }
      // Your own password is changed on your Profile, with the current one.
      if (target.role === "coordinator" && sameId(req.params.id, (req as AuthedRequest).auth?.id)) {
        return res.status(409).json({
          message: "Change your own password from your Profile.",
        });
      }
      try {
        const password = typeof req.body?.password === "string" ? req.body.password : "";
        const policyError = passwordPolicyError(password);
        if (policyError) {
          return res.status(400).json({ message: policyError });
        }

        const result = await pool.query<{ email: string; name: string }>(
          `
          UPDATE ${target.table}
          SET password = $1, must_change_password = TRUE, auth_version = auth_version + 1
          WHERE ${target.idColumn} = $2
          RETURNING email, name
          `,
          [await hashPassword(password), req.params.id]
        );
        if (result.rows.length === 0) {
          return res.status(404).json({ message: "Account not found." });
        }

        const account = result.rows[0];
        closeNotificationStreams({ role: target.role, id: String(req.params.id) });
        await quietly("CLEAR LOGIN LOCK ERROR", () =>
          pool.query(`DELETE FROM login_attempts WHERE key_hash = ANY($1::text[])`, [
            [
              loginAttemptKey(target.role, account.email),
              loginAttemptKey(target.role, req.params.id),
            ],
          ])
        );

        return res.json({
          message: `Password reset for ${account.name}. They must set their own at next login.`,
        });
      } catch (error) {
        console.error("COORDINATOR PASSWORD RESET ERROR:", error);
        return res.status(500).json({ message: "Failed to reset the password." });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | ANNOUNCEMENTS, AS THEIR READERS SEE THEM
  |--------------------------------------------------------------------------
  |
  | An announcement also arrives as a notification, but a notification list
  | is soon buried. This gives a student or supervisor the announcements
  | meant for them in one place: those sent to their kind of account (or to
  | everyone) and, when one was sent to a single company, only if it is
  | theirs. A withdrawn announcement is deleted, so it is not listed.
  |
  */

  app.get("/api/announcements", requireRole(["student", "supervisor"]), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      const result = await pool.query(
        `
        SELECT a.id, a.title, a.message, a.created_at
        FROM announcements a
        WHERE a.audience IN ($1, 'everyone')
          AND (
            a.company IS NULL OR TRIM(a.company) = ''
            OR LOWER(TRIM(a.company)) = LOWER(TRIM(COALESCE((
              SELECT company FROM ${auth.role === "student" ? "students" : "supervisors"}
              WHERE ${auth.role === "student" ? "student_id" : "supervisor_id"} = $2
            ), '')))
          )
        ORDER BY a.created_at DESC, a.id DESC
        LIMIT 100
        `,
        [auth.role === "student" ? "students" : "supervisors", auth.id]
      );
      // Having the list is having seen what is on it. Recorded once each;
      // a failure to record it never keeps the list from the reader.
      if (result.rows.length > 0) {
        await quietly("RECORD ANNOUNCEMENT READS ERROR", () =>
          pool.query(
            `INSERT INTO announcement_reads (announcement_id, role, account_id)
             SELECT id, $2, $3 FROM UNNEST($1::int[]) AS id
             ON CONFLICT (announcement_id, role, account_id) DO NOTHING`,
            [result.rows.map((row) => row.id), auth.role, auth.id]
          )
        );
      }
      return res.json({ announcements: result.rows });
    } catch (error) {
      console.error("GET MY ANNOUNCEMENTS ERROR:", error);
      return res.status(500).json({ message: "Failed to load announcements." });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | COMPANIES
  |--------------------------------------------------------------------------
  |
  | Host companies as records: contact details, the agreement's dates and
  | how many interns each takes. Students, supervisors and complaints are
  | linked to a company by the name typed on them (migration 020 keeps the
  | link in step), so the text everyone already sees stays as it is.
  |
  | The older GET /api/coordinator/companies, further down, still answers
  | with a plain list of names for the announcements page. These routes use
  | a different address so that answer does not change.
  |
  */

  type CompanyInput = {
    name: string;
    address: string | null;
    contact_person: string | null;
    contact_email: string | null;
    contact_phone: string | null;
    moa_start: string | null;
    moa_expiry: string | null;
    slots: number | null;
    /** Migration 060. Undefined when the request leaves them out: they are then kept as they are. */
    industry?: string | null;
    website?: string | null;
    hr_contact?: string | null;
    hte_type?: string;
  };

  /** Reads and checks a company from a request; returns the reason it is refused, if it is. */
  function readCompany(body: unknown): { company: CompanyInput } | { problem: string } {
    const input = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const optional = (value: unknown, max: number) => text(value).slice(0, max) || null;

    const name = text(input.name);
    if (name.length < 2 || name.length > 150) {
      return { problem: "Give the company a name (2 to 150 characters)." };
    }
    const contactEmail = optional(input.contact_email, 200);
    if (contactEmail && !EMAIL_PATTERN.test(contactEmail)) {
      return { problem: "That contact email does not look right." };
    }
    const moaStart = optional(input.moa_start, 10);
    const moaExpiry = optional(input.moa_expiry, 10);
    for (const date of [moaStart, moaExpiry]) {
      if (date && (!DATE_PATTERN.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)))) {
        return { problem: "Agreement dates must be written as YYYY-MM-DD." };
      }
    }
    if (moaStart && moaExpiry && moaExpiry < moaStart) {
      return { problem: "The agreement cannot end before it starts." };
    }
    const given = (key: string) => Object.prototype.hasOwnProperty.call(input, key);
    const website = given("website") ? optional(input.website, 200) : undefined;
    if (website && !/^https?:\/\/[^\s/$.?#][^\s]*$/i.test(website)) {
      return { problem: "Write the website as a full address, starting with https://." };
    }
    // Phase 1.3: government, private or university (migration 083). Left out: unchanged, or government when new.
    const hteType = given("hte_type") ? input.hte_type : undefined;
    if (hteType !== undefined && !["government", "private", "university"].includes(hteType as string)) {
      return { problem: "The kind of company is government, private or university." };
    }
    let slots: number | null = null;
    if (input.slots !== undefined && input.slots !== null && input.slots !== "") {
      slots = Number(input.slots);
      if (!Number.isInteger(slots) || slots < 0 || slots > 10000) {
        return { problem: "Slots must be a whole number, 0 or more." };
      }
    }
    return {
      company: {
        name,
        address: optional(input.address, 300),
        contact_person: optional(input.contact_person, 150),
        contact_email: contactEmail,
        contact_phone: optional(input.contact_phone, 40),
        moa_start: moaStart,
        moa_expiry: moaExpiry,
        slots,
        industry: given("industry") ? optional(input.industry, 120) : undefined,
        website,
        hr_contact: given("hr_contact") ? optional(input.hr_contact, 150) : undefined,
        hte_type: hteType as string | undefined,
      },
    };
  }

  const COMPANY_COLUMNS = `
    c.id, c.name, c.address, c.contact_person, c.contact_email, c.contact_phone,
    TO_CHAR(c.moa_start, 'YYYY-MM-DD') AS moa_start,
    TO_CHAR(c.moa_expiry, 'YYYY-MM-DD') AS moa_expiry,
    c.slots, c.industry, c.website, c.hr_contact, c.is_active, c.created_at, c.updated_at,
    c.hte_type, c.status, c.version, c.moa_notarized, TO_CHAR(c.moa_notarized_on, 'YYYY-MM-DD') AS moa_notarized_on,
    c.moa_document_name AS moa_file,
    c.latitude::float AS latitude, c.longitude::float AS longitude, c.radius_m,
    ${companyProfileColumns("c")}
  `;

  app.get("/api/coordinator/company-records", requireCoordinator, async (_req, res) => {
    try {
      // Plan B Task 4: the companies inside the coordinator's scope (auth/scope.ts
      // companyScopeSql), counting only the students inside it.
      const scope = currentScope();
      const companiesInScope = companyScopeSql(scope, "c", 0);
      const studentsInScope = traineeScopeSql(scope, "s", companiesInScope.values.length);
      const typedStudents = traineeScopeSql(scope, "s", 0);
      const typedSupervisors = supervisorScopeSql(scope, "sup", typedStudents.values.length);
      const [companies, unlinked] = await Promise.all([
        pool.query(
          `
          SELECT ${COMPANY_COLUMNS},
                 (SELECT COUNT(*)::int FROM students s
                   WHERE s.company_id = c.id AND s.is_active = TRUE AND ${studentsInScope.sql}) AS active_students,
                 (SELECT COUNT(*)::int FROM students s WHERE s.company_id = c.id AND ${studentsInScope.sql}) AS students,
                 (SELECT COUNT(*)::int FROM supervisors p
                   WHERE p.company_id = c.id AND p.is_active = TRUE) AS supervisors,
                 (SELECT COUNT(*)::int FROM site_visits v WHERE v.company_id = c.id AND v.status = 'done') AS visits,
                 (SELECT TO_CHAR(MAX(v.visit_date), 'YYYY-MM-DD') FROM site_visits v
                   WHERE v.company_id = c.id AND v.status = 'done') AS last_visit
          FROM companies c
          WHERE ${companiesInScope.sql}
          ORDER BY c.is_active DESC, LOWER(c.name)
          `,
          [...companiesInScope.values, ...studentsInScope.values]
        ),
        // Names typed on accounts inside the scope that match no company record yet.
        pool.query<{ name: string; people: number }>(
          `
          SELECT MIN(TRIM(company)) AS name, COUNT(*)::int AS people
          FROM (
            SELECT s.company FROM students s WHERE s.company_id IS NULL AND s.is_active = TRUE AND ${typedStudents.sql}
            UNION ALL
            SELECT sup.company FROM supervisors sup WHERE sup.company_id IS NULL AND sup.is_active = TRUE AND ${typedSupervisors.sql}
          ) typed
          WHERE company IS NOT NULL AND TRIM(company) <> ''
          GROUP BY LOWER(TRIM(company))
          ORDER BY LOWER(MIN(TRIM(company)))
          `,
          [...typedStudents.values, ...typedSupervisors.values]
        ),
      ]);
      return res.json({ companies: companies.rows, unlinked: unlinked.rows });
    } catch (error) {
      console.error("GET COMPANY RECORDS ERROR:", error);
      return res.status(500).json({ message: "Failed to load companies." });
    }
  });

  /** Links accounts and complaints whose typed company matches this record's name. */
  // Accounts that already carry this name become its people. A trainee's is a
  // deployment (Plan B Task 8, services/placementService.ts).
  async function linkTypedNames(client: PoolClient, companyId: number, name: string, actor: { id: string }) {
    await linkTypedStudents(client, companyId, name, actor);
    await client.query(
      `UPDATE supervisors SET company_id = $1
       WHERE company_id IS DISTINCT FROM $1 AND LOWER(TRIM(company)) = LOWER(TRIM($2))`,
      [companyId, name]
    );
    await client.query(
      `UPDATE complaints SET company_id = $1
       WHERE company_id IS DISTINCT FROM $1 AND LOWER(TRIM(company_name)) = LOWER(TRIM($2))`,
      [companyId, name]
    );
  }

  app.post("/api/coordinator/company-records", requireCoordinator, async (req, res) => {
    const read = readCompany(req.body);
    if ("problem" in read) return res.status(400).json({ message: read.problem });
    const company = read.company;
    const profile = readCompanyProfile(req.body);
    if ("problem" in profile) return res.status(400).json({ message: profile.problem });
    // Plan B Task 4: on a campus of the coordinator who adds it, so it is
    // inside their scope (services/campuses.ts; a refusal is answered by the
    // global handler). A new company is otherwise linked to Lingayen by a
    // trigger (migration 094): a system grant naming no campus keeps that.
    const scope = currentScope();
    const namedCampus = req.body?.campus_id !== undefined && req.body?.campus_id !== null && req.body?.campus_id !== "";
    const campusId = seesEveryone(scope) && !namedCampus ? null : await campusForCreate(pool, scope, req.body?.campus_id);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Trainees first, then the company: the one lock order (placementService).
      await lockTraineesOfCompany(client, null, [company.name]);
      const duplicate = await client.query(
        `SELECT 1 FROM companies WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))`,
        [company.name]
      );
      if (duplicate.rows.length > 0) {
        await client.query("ROLLBACK");
        return res.status(409).json({ message: "There is already a company with that name." });
      }
      const saved = await client.query(
        `
        INSERT INTO companies
          (name, address, contact_person, contact_email, contact_phone, moa_start, moa_expiry, slots,
           industry, website, hr_contact, hte_type, status)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        RETURNING id
        `,
        [
          company.name, company.address, company.contact_person, company.contact_email,
          company.contact_phone, company.moa_start, company.moa_expiry, company.slots,
          company.industry ?? null, company.website ?? null, company.hr_contact ?? null,
          company.hte_type ?? "government",
          // Phase 1.3: a private company is approved only after a screening that passed.
          company.hte_type === "private" ? "applied" : "approved",
        ]
      );
      const extra = companyProfileSet(profile.profile, 2);
      if (extra.sets.length > 0) {
        await client.query(`UPDATE companies SET ${extra.sets.join(", ")} WHERE id = $1`, [saved.rows[0].id, ...extra.values]);
      }
      if (campusId !== null) {
        await client.query(`DELETE FROM company_campuses WHERE company_id = $1`, [saved.rows[0].id]);
        await client.query(`INSERT INTO company_campuses (company_id, campus_id) VALUES ($1, $2)`, [saved.rows[0].id, campusId]);
      }
      // Accounts that already carry this name become its people.
      await linkTypedNames(client, saved.rows[0].id, company.name, { id: String((req as AuthedRequest).auth?.id ?? "") });
      const result = await client.query(
        `SELECT ${COMPANY_COLUMNS} FROM companies c WHERE c.id = $1`,
        [saved.rows[0].id]
      );
      await client.query("COMMIT");
      return res.status(201).json({ message: "Company added.", company: result.rows[0] });
    } catch (error) {
      await quietly("COMPANY CREATE ROLLBACK ERROR", () => client.query("ROLLBACK"));
      console.error("CREATE COMPANY ERROR:", error);
      return res.status(500).json({ message: "Failed to add the company." });
    } finally {
      client.release();
    }
  });

  app.put("/api/coordinator/company-records/:id", requireCoordinator, async (req, res) => {
    if (!/^\d+$/.test(String(req.params.id))) {
      return res.status(404).json({ message: "Company not found." });
    }
    const read = readCompany(req.body);
    if ("problem" in read) return res.status(400).json({ message: read.problem });
    const company = read.company;
    const profile = readCompanyProfile(req.body);
    if ("problem" in profile) return res.status(400).json({ message: profile.problem });
    const id = Number(req.params.id);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Trainees first (those at it, and those who typed the new name), then
      // the company row: the one lock order (placementService), so a rename
      // and a placement at the same company cannot deadlock.
      await lockTraineesOfCompany(client, id, [company.name]);
      const current = await client.query<{ name: string }>(
        `SELECT name FROM companies WHERE id = $1 FOR UPDATE`,
        [id]
      );
      if (current.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ message: "Company not found." });
      }
      const duplicate = await client.query(
        `SELECT 1 FROM companies WHERE id <> $1 AND LOWER(TRIM(name)) = LOWER(TRIM($2))`,
        [id, company.name]
      );
      if (duplicate.rows.length > 0) {
        await client.query("ROLLBACK");
        return res.status(409).json({ message: "There is already a company with that name." });
      }
      await client.query(
        `
        UPDATE companies SET
          name = $2, address = $3, contact_person = $4, contact_email = $5,
          contact_phone = $6, moa_start = $7, moa_expiry = $8, slots = $9,
          industry = CASE WHEN $10::boolean THEN $11 ELSE industry END,
          website = CASE WHEN $12::boolean THEN $13 ELSE website END,
          hr_contact = CASE WHEN $14::boolean THEN $15 ELSE hr_contact END,
          hte_type = COALESCE($16, hte_type),
          updated_at = NOW()
        WHERE id = $1
        `,
        [
          id, company.name, company.address, company.contact_person, company.contact_email,
          company.contact_phone, company.moa_start, company.moa_expiry, company.slots,
          company.industry !== undefined, company.industry ?? null,
          company.website !== undefined, company.website ?? null,
          company.hr_contact !== undefined, company.hr_contact ?? null,
          company.hte_type ?? null,
        ]
      );
      const extra = companyProfileSet(profile.profile, 2);
      if (extra.sets.length > 0) {
        await client.query(`UPDATE companies SET ${extra.sets.join(", ")} WHERE id = $1`, [id, ...extra.values]);
      }
      // Phase 1.3: made private without a screening that passed, it is no longer approved.
      await client.query(
        `UPDATE companies SET status = 'screening', version = version + 1
         WHERE id = $1 AND hte_type = 'private' AND status = 'approved'
           AND NOT EXISTS (SELECT 1 FROM company_screenings WHERE company_id = $1 AND decision IN ('pass', 'conditional'))`,
        [id]
      );
      // A renamed company takes its people with it: the name typed on each of
      // them is rewritten, which is what every other screen shows.
      if (current.rows[0].name.trim() !== company.name) {
        await companyRenamed(client, id, company.name);
        await client.query(`UPDATE supervisors SET company = $2 WHERE company_id = $1`, [id, company.name]);
        await client.query(`UPDATE complaints SET company_name = $2 WHERE company_id = $1`, [id, company.name]);
      }
      await linkTypedNames(client, id, company.name, { id: String((req as AuthedRequest).auth?.id ?? "") });
      const result = await client.query(
        `SELECT ${COMPANY_COLUMNS} FROM companies c WHERE c.id = $1`,
        [id]
      );
      await client.query("COMMIT");
      return res.json({ message: "Company updated.", company: result.rows[0] });
    } catch (error) {
      await quietly("COMPANY UPDATE ROLLBACK ERROR", () => client.query("ROLLBACK"));
      console.error("UPDATE COMPANY ERROR:", error);
      return res.status(500).json({ message: "Failed to update the company." });
    } finally {
      client.release();
    }
  });

  // A company is never deleted: its students' records refer to it. One that
  // no longer hosts interns is marked inactive and drops out of the pickers.
  app.patch("/api/coordinator/company-records/:id/status", requireCoordinator, async (req, res) => {
    try {
      if (!/^\d+$/.test(String(req.params.id))) {
        return res.status(404).json({ message: "Company not found." });
      }
      if (typeof req.body?.is_active !== "boolean") {
        return res.status(400).json({ message: "Say whether the company is active." });
      }
      const result = await pool.query(
        `UPDATE companies c SET is_active = $2, updated_at = NOW() WHERE c.id = $1
         RETURNING ${COMPANY_COLUMNS}`,
        [Number(req.params.id), req.body.is_active]
      );
      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Company not found." });
      }
      return res.json({
        message: req.body.is_active ? "Company marked active." : "Company marked inactive.",
        company: result.rows[0],
      });
    } catch (error) {
      console.error("COMPANY STATUS ERROR:", error);
      return res.status(500).json({ message: "Failed to update the company." });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | TERMS
  |--------------------------------------------------------------------------
  |
  | A term groups one batch of interns by dates. Closing a term deactivates
  | its students together and keeps every record; reopening it reactivates
  | exactly the students that closing deactivated. See migration 021.
  |
  */

  /** Phase 2.6: the semester and academic year, when the form sends them (undefined: not sent, keep them). */
  type TermSemester = { given: boolean; semester: string | null; academicYear: string | null };

  function readTerm(body: unknown): { term: { name: string; start: string; end: string } & TermSemester } | { problem: string } {
    const input = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const name = text(input.name);
    const start = text(input.start_date);
    const end = text(input.end_date);
    if (name.length < 2 || name.length > 80) {
      return { problem: "Give the term a name (2 to 80 characters)." };
    }
    for (const date of [start, end]) {
      if (!DATE_PATTERN.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
        return { problem: "A term needs a start date and an end date, written as YYYY-MM-DD." };
      }
    }
    if (end < start) return { problem: "The term cannot end before it starts." };
    const given = "semester" in input || "academic_year" in input;
    const semester = text(input.semester) || null;
    const academicYear = text(input.academic_year) || null;
    if (semester && !isSemester(semester)) return { problem: "Choose the first semester, the second, or midyear." };
    if (academicYear && !(/^\d{4}-\d{4}$/.test(academicYear) && Number(academicYear.slice(5)) === Number(academicYear.slice(0, 4)) + 1)) {
      return { problem: "Write the academic year as 2026-2027." };
    }
    return { term: { name, start, end, given, semester, academicYear } };
  }

  /**
   * A term's columns. Its students are counted inside the reader's scope only
   * (Plan B Task 4), as monitoring lists them: the Terms page and a term's
   * monitoring agree. Values numbered after the query's own `paramsSoFar`.
   */
  const termColumns = (paramsSoFar: number) => {
    const inScope = traineeScopeSql(currentScope(), "s", paramsSoFar);
    return {
      sql: `
    t.id, t.name,
    TO_CHAR(t.start_date, 'YYYY-MM-DD') AS start_date,
    TO_CHAR(t.end_date, 'YYYY-MM-DD') AS end_date,
    t.is_closed, t.closed_at, t.semester, t.academic_year,
    (SELECT COUNT(*)::int FROM students s WHERE s.term_id = t.id AND ${inScope.sql}) AS students,
    (SELECT COUNT(*)::int FROM students s WHERE s.term_id = t.id AND s.is_active = TRUE AND ${inScope.sql}) AS active_students,
    JSONB_ARRAY_LENGTH(t.closed_student_ids) AS deactivated_on_close
  `,
      values: inScope.values,
    };
  };

  const termId = (value: unknown): number | null =>
    /^\d{1,9}$/.test(String(value)) ? Number(value) : null;

  app.get("/api/coordinator/terms", requireCoordinator, async (_req, res) => {
    try {
      const columns = termColumns(0);
      const unassignedInScope = traineeScopeSql(currentScope(), "s", 0);
      const [terms, unassigned] = await Promise.all([
        pool.query(`SELECT ${columns.sql} FROM terms t ORDER BY t.start_date DESC, t.id DESC`, columns.values),
        pool.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM students s WHERE s.term_id IS NULL AND s.is_active = TRUE AND ${unassignedInScope.sql}`,
          unassignedInScope.values
        ),
      ]);
      return res.json({ terms: terms.rows, unassigned_active_students: unassigned.rows[0].count });
    } catch (error) {
      console.error("GET TERMS ERROR:", error);
      return res.status(500).json({ message: "Failed to load the terms." });
    }
  });

  app.post("/api/coordinator/terms", requireCoordinator, async (req, res) => {
    try {
      const read = readTerm(req.body);
      if ("problem" in read) return res.status(400).json({ message: read.problem });
      const duplicate = await pool.query(
        `SELECT 1 FROM terms WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))`,
        [read.term.name]
      );
      if (duplicate.rows.length > 0) {
        return res.status(409).json({ message: "There is already a term with that name." });
      }
      const saved = await pool.query<{ id: number }>(
        `INSERT INTO terms (name, start_date, end_date, semester, academic_year) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [read.term.name, read.term.start, read.term.end, read.term.semester, read.term.academicYear]
      );
      const columns = termColumns(1);
      const result = await pool.query(`SELECT ${columns.sql} FROM terms t WHERE t.id = $1`, [
        saved.rows[0].id,
        ...columns.values,
      ]);
      return res.status(201).json({ message: "Term added.", term: result.rows[0] });
    } catch (error) {
      console.error("CREATE TERM ERROR:", error);
      return res.status(500).json({ message: "Failed to add the term." });
    }
  });

  app.put("/api/coordinator/terms/:id", requireCoordinator, async (req, res) => {
    try {
      const id = termId(req.params.id);
      if (id === null) return res.status(404).json({ message: "Term not found." });
      const read = readTerm(req.body);
      if ("problem" in read) return res.status(400).json({ message: read.problem });
      const duplicate = await pool.query(
        `SELECT 1 FROM terms WHERE id <> $1 AND LOWER(TRIM(name)) = LOWER(TRIM($2))`,
        [id, read.term.name]
      );
      if (duplicate.rows.length > 0) {
        return res.status(409).json({ message: "There is already a term with that name." });
      }
      const updated = await pool.query(
        `UPDATE terms SET name = $2, start_date = $3, end_date = $4,
                semester = CASE WHEN $5::boolean THEN $6 ELSE semester END,
                academic_year = CASE WHEN $5::boolean THEN $7 ELSE academic_year END
         WHERE id = $1 RETURNING id`,
        [id, read.term.name, read.term.start, read.term.end, read.term.given, read.term.semester, read.term.academicYear]
      );
      if (updated.rows.length === 0) return res.status(404).json({ message: "Term not found." });
      const columns = termColumns(1);
      const result = await pool.query(`SELECT ${columns.sql} FROM terms t WHERE t.id = $1`, [id, ...columns.values]);
      return res.json({ message: "Term updated.", term: result.rows[0] });
    } catch (error) {
      console.error("UPDATE TERM ERROR:", error);
      return res.status(500).json({ message: "Failed to update the term." });
    }
  });

  // Puts students in a term: the listed ones, or every active student that
  // has no term yet (`unassigned: true`).
  app.post("/api/coordinator/terms/:id/students", requireCoordinator, async (req, res) => {
    try {
      const id = termId(req.params.id);
      if (id === null) return res.status(404).json({ message: "Term not found." });
      const term = await pool.query<{ is_closed: boolean }>(
        `SELECT is_closed FROM terms WHERE id = $1`,
        [id]
      );
      if (term.rows.length === 0) return res.status(404).json({ message: "Term not found." });
      if (term.rows[0].is_closed) {
        return res.status(409).json({ message: "That term is closed. Reopen it before adding students." });
      }

      const everyoneWithout = req.body?.unassigned === true;
      const listed: unknown = req.body?.student_ids;
      if (!everyoneWithout) {
        if (!Array.isArray(listed) || listed.length === 0 || listed.length > 1000) {
          return res.status(400).json({ message: "Choose the students to add to the term." });
        }
        if (listed.some((value) => typeof value !== "string" || !value.trim() || value.length > 50)) {
          return res.status(400).json({ message: "That list of students is not readable." });
        }
      }
      // Task 4: only students inside the coordinator's scope; one outside is
      // left out as one who does not exist is (the count cannot tell them apart).
      const scope = currentScope();
      const result = everyoneWithout
        ? await pool.query(
            `UPDATE students s SET term_id = $1 WHERE s.term_id IS NULL AND s.is_active = TRUE AND ${traineeScopeSql(scope, "s", 1).sql}`,
            [id, ...traineeScopeSql(scope, "s", 1).values]
          )
        : await pool.query(
            `UPDATE students s SET term_id = $1 WHERE s.student_id = ANY($2::text[]) AND ${traineeScopeSql(scope, "s", 2).sql}`,
            [id, (listed as string[]).map((value) => value.trim()), ...traineeScopeSql(scope, "s", 2).values]
          );
      const count = result.rowCount ?? 0;
      return res.json({
        message: `${count} student${count === 1 ? "" : "s"} added to the term.`,
        count,
      });
    } catch (error) {
      console.error("ASSIGN TERM ERROR:", error);
      return res.status(500).json({ message: "Failed to add the students to the term." });
    }
  });

  /**
   * Task 4 (fix round 2): how many of the students and blocks a term close or
   * reopen would touch are outside the reader's scope, in words ("3 students
   * and 1 block"), or null when none is (always, for a system grant). Counts
   * only: who they are is not told. `students` and `blocks` are conditions on
   * `s` and `b` using `values` as $1, $2, ...
   */
  async function outsideTermScope(
    db: Pick<PoolClient, "query">,
    students: string,
    blocks: string,
    values: unknown[]
  ): Promise<string | null> {
    const scope = currentScope();
    if (seesEveryone(scope)) return null;
    const studentsInScope = traineeScopeSql(scope, "s", values.length);
    const blocksInScope = blockScopeSql(scope, "b", values.length);
    const counted = await db.query<{ students: number; blocks: number }>(
      `SELECT (SELECT COUNT(*)::int FROM students s WHERE ${students} AND NOT (${studentsInScope.sql})) AS students,
              (SELECT COUNT(*)::int FROM blocks b WHERE ${blocks} AND NOT (${blocksInScope.sql})) AS blocks`,
      // Both clauses take the same four values, in the same order.
      [...values, ...studentsInScope.values]
    );
    const { students: n, blocks: m } = counted.rows[0];
    if (n === 0 && m === 0) return null;
    const words = [
      n > 0 ? `${n} student${n === 1 ? "" : "s"}` : "",
      m > 0 ? `${m} block${m === 1 ? "" : "s"}` : "",
    ].filter(Boolean);
    return words.join(" and ");
  }

  app.post("/api/coordinator/terms/:id/close", requireCoordinator, async (req, res) => {
    const id = termId(req.params.id);
    if (id === null) return res.status(404).json({ message: "Term not found." });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const term = await client.query<{ is_closed: boolean }>(
        `SELECT is_closed FROM terms WHERE id = $1 FOR UPDATE`,
        [id]
      );
      if (term.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ message: "Term not found." });
      }
      if (term.rows[0].is_closed) {
        await client.query("ROLLBACK");
        return res.status(409).json({ message: "That term is already closed." });
      }
      // Task 4 (ruled, fix round 2): a term is the university's and closes
      // for everyone in it, so only someone who can see everyone in it may
      // close it. Active students or blocks outside the closer's scope: 409,
      // with counts only, and nothing changes. A system grant closes any.
      const outside = await outsideTermScope(client, `s.term_id = $1 AND s.is_active = TRUE`, `b.term_id = $1 AND b.is_active = TRUE`, [id]);
      if (outside) {
        await client.query("ROLLBACK");
        return res.status(409).json({ code: "TERM_OUTSIDE_SCOPE", message: `${outside} in this term belong to other programs or campuses; ask the OJT Director to close it.` });
      }
      // Deactivate, never delete: every record of these students stays.
      // Task 4 (fix round 3): the term row's lock does not stop a student
      // being added to the term meanwhile, so the writes themselves stay
      // inside the closer's scope (TRUE for a system grant), and the count
      // is made again before committing (below).
      const scope = currentScope();
      const studentsInScope = traineeScopeSql(scope, "s", 1);
      const deactivated = await client.query<{ student_id: string }>(
        `UPDATE students s SET is_active = FALSE
         WHERE s.term_id = $1 AND s.is_active = TRUE AND ${studentsInScope.sql}
         RETURNING s.student_id`,
        [id, ...studentsInScope.values]
      );
      const ids = deactivated.rows.map((row) => String(row.student_id));
      // The term's blocks go with it, and are remembered the same way, so
      // they stop being offered in pickers and filters.
      const blocksInScope = blockScopeSql(scope, "b", 1);
      const blocks = await client.query<{ id: number }>(
        `UPDATE blocks b SET is_active = FALSE, updated_at = NOW()
         WHERE b.term_id = $1 AND b.is_active = TRUE AND ${blocksInScope.sql}
         RETURNING b.id`,
        [id, ...blocksInScope.values]
      );
      // Anyone outside the scope who joined the term since the first count
      // (each statement sees what is committed when it starts): still active
      // here, so the term would be half closed. Undo it all, as above.
      const joined = await outsideTermScope(client, `s.term_id = $1 AND s.is_active = TRUE`, `b.term_id = $1 AND b.is_active = TRUE`, [id]);
      if (joined) {
        await client.query("ROLLBACK");
        return res.status(409).json({ code: "TERM_OUTSIDE_SCOPE", message: `${joined} in this term belong to other programs or campuses; ask the OJT Director to close it.` });
      }
      await client.query(
        `UPDATE terms SET is_closed = TRUE, closed_at = NOW(),
                closed_student_ids = $2::jsonb, closed_block_ids = $3::jsonb
         WHERE id = $1`,
        [id, JSON.stringify(ids), JSON.stringify(blocks.rows.map((row) => row.id))]
      );
      if (ids.length > 0) {
        await client.query(
          `DELETE FROM web_push_subscriptions WHERE role = 'student' AND account_id = ANY($1::text[])`,
          [ids]
        );
      }
      await client.query("COMMIT");
      // Their open pages stop receiving live updates straight away.
      for (const studentId of ids) closeNotificationStreams({ role: "student", id: studentId });
      return res.json({
        message: `Term closed. ${ids.length} student${ids.length === 1 ? " was" : "s were"} deactivated; their records are kept.`,
        deactivated: ids.length,
        blocks_deactivated: blocks.rows.length,
      });
    } catch (error) {
      await quietly("TERM CLOSE ROLLBACK ERROR", () => client.query("ROLLBACK"));
      console.error("CLOSE TERM ERROR:", error);
      return res.status(500).json({ message: "Failed to close the term. Nothing was changed." });
    } finally {
      client.release();
    }
  });

  app.post("/api/coordinator/terms/:id/reopen", requireCoordinator, async (req, res) => {
    const id = termId(req.params.id);
    if (id === null) return res.status(404).json({ message: "Term not found." });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const term = await client.query<{
        is_closed: boolean;
        closed_student_ids: string[];
        closed_block_ids: number[];
      }>(
        `SELECT is_closed, closed_student_ids, closed_block_ids FROM terms WHERE id = $1 FOR UPDATE`,
        [id]
      );
      if (term.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ message: "Term not found." });
      }
      if (!term.rows[0].is_closed) {
        await client.query("ROLLBACK");
        return res.status(409).json({ message: "That term is not closed." });
      }
      // Only the students the closing deactivated, and only if they are
      // still in this term: someone deactivated for another reason stays so.
      const ids = Array.isArray(term.rows[0].closed_student_ids)
        ? term.rows[0].closed_student_ids.map(String)
        : [];
      // Task 4 (ruled, fix round 2): reopened only by someone who can see
      // every student and block the closing switched off (a system grant: any).
      const closedBlocks = Array.isArray(term.rows[0].closed_block_ids)
        ? term.rows[0].closed_block_ids.map(Number).filter(Number.isSafeInteger)
        : [];
      const outside = await outsideTermScope(client, `s.student_id = ANY($1::text[])`, `b.id = ANY($2::int[])`, [ids, closedBlocks]);
      if (outside) {
        await client.query("ROLLBACK");
        return res.status(409).json({ code: "TERM_OUTSIDE_SCOPE", message: `${outside} closed with this term belong to other programs or campuses; ask the OJT Director to reopen it.` });
      }
      const reactivated = await client.query(
        `UPDATE students SET is_active = TRUE
         WHERE term_id = $1 AND is_active = FALSE AND student_id = ANY($2::text[])`,
        [id, ids]
      );
      // The blocks the closing switched off, and no others: one a
      // coordinator deactivated before the term closed stays off.
      const blockIds = Array.isArray(term.rows[0].closed_block_ids)
        ? term.rows[0].closed_block_ids.map(Number).filter(Number.isSafeInteger)
        : [];
      const restored = await client.query(
        `UPDATE blocks SET is_active = TRUE, updated_at = NOW()
         WHERE term_id = $1 AND is_active = FALSE AND id = ANY($2::int[])`,
        [id, blockIds]
      );
      await client.query(
        `UPDATE terms SET is_closed = FALSE, closed_at = NULL,
                closed_student_ids = '[]'::jsonb, closed_block_ids = '[]'::jsonb
         WHERE id = $1`,
        [id]
      );
      await client.query("COMMIT");
      const count = reactivated.rowCount ?? 0;
      return res.json({
        message: `Term reopened. ${count} student${count === 1 ? " was" : "s were"} reactivated.`,
        reactivated: count,
        blocks_reactivated: restored.rowCount ?? 0,
      });
    } catch (error) {
      await quietly("TERM REOPEN ROLLBACK ERROR", () => client.query("ROLLBACK"));
      console.error("REOPEN TERM ERROR:", error);
      return res.status(500).json({ message: "Failed to reopen the term. Nothing was changed." });
    } finally {
      client.release();
    }
  });

  /*
  |--------------------------------------------------------------------------
  | AUDIT LOG (READ-ONLY)
  |--------------------------------------------------------------------------
  |
  | The rows are written by services/audit.ts as actions happen. This is the
  | coordinator's view of them: newest first, a page at a time, filtered by
  | kind of action, who did it, the record it is about, or a date range.
  | There is no route that changes or removes a row.
  |
  | The filters, all optional:
  |   action       a kind ("attendance") or one action ("attendance.approve")
  |   actor_role   student, supervisor or coordinator
  |   person       part of the name, or the id, of whoever did it
  |   entity_type  the kind of record it is about, with or without
  |   entity_id    that record's id
  |   from, to     days, YYYY-MM-DD. A day is the day in the Philippines:
  |                created_at is a moment in time, and it is turned into
  |                Manila's date before it is compared, so an entry made at
  |                23:30 belongs to that day and one at 00:30 to the next.
  |   q            looks in the person, their id and the record id at once
  |   term, college, program, block, company, supervisor
  |                the entries ABOUT those students: ones whose record is a
  |                student among them, or that name one of them in their
  |                details. An entry about, say, an attendance log is found
  |                only if its details name the student.
  |
  | Scope (Plan B Task 2): only the entries the reader may see, by an
  | allowlist (services/auditScope.ts). The Director reads the whole log; the
  | administrator never an entry about a student.
  |
  */

  /** Reads the audit filters, or says what is wrong with them. */
  function auditFilters(query: Record<string, unknown>, reader: { role: string; id: string } | undefined):
    | { problem: string }
    | { where: string; joins: string; values: unknown[]; summary: Record<string, string> } {
    const action = text(query.action).slice(0, 60);
    const actorRole = text(query.actor_role);
    const search = text(query.q).slice(0, 100);
    const from = text(query.from);
    const to = text(query.to);
    const person = text(query.person).slice(0, 100);
    const entityType = text(query.entity_type).slice(0, 40);
    const entityId = text(query.entity_id).slice(0, 80);

    // Written as a date, and a real one: "2026-13-40" has the shape but is no day.
    const realDay = (value: string) =>
      DATE_PATTERN.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
    if ((from && !realDay(from)) || (to && !realDay(to))) {
      return { problem: "Dates must be written as YYYY-MM-DD." };
    }
    if (from && to && from > to) {
      return { problem: "The start date must not be after the end date." };
    }
    if (actorRole && !["student", "supervisor", "coordinator", "director", "admin"].includes(actorRole)) {
      return { problem: "That is not a kind of account." };
    }
    if (entityType && !/^[a-z_]+$/.test(entityType)) {
      return { problem: "That is not a kind of record." };
    }
    const read = readStudentFilters(query);
    if ("problem" in read) return read;
    // The reader's scope is applied on its own below, not as a chosen filter.
    const { scope: _scope, ...chosenFilters } = read.filters;
    const subject = { filters: chosenFilters as StudentFilters };
    const chosen = hasFilters(subject.filters)
      ? `(SELECT student_id FROM students WHERE TRUE${filterConditions(subject.filters, "")})`
      : "";

    const summary: Record<string, string> = {};
    for (const [key, value] of Object.entries({
      action, actor_role: actorRole, person, entity_type: entityType, entity_id: entityId, from, to, q: search,
    })) {
      if (value) summary[key] = value;
    }
    for (const [key, value] of Object.entries(subject.filters)) {
      // A coordinator's scope is who they are, not a filter they chose (Phase 1.6).
      if (value !== undefined && key !== "scope") summary[key] = String(value);
    }
    const bound = bindFilters(
      `
        WHERE ($1 = '' OR a.action = $1 OR a.action LIKE $1 || '.%')
          AND ($2 = '' OR a.actor_role = $2)
          AND ($3 = '' OR ${phSql.date("a.created_at")} >= $3::date)
          AND ($4 = '' OR ${phSql.date("a.created_at")} <= $4::date)
          AND ($5 = ''
            OR a.actor_id ILIKE '%' || $5 || '%'
            OR a.entity_id ILIKE '%' || $5 || '%'
            OR COALESCE(st.name, sup.name, co.name, dir.name, adm.name, '') ILIKE '%' || $5 || '%')
          AND ($6 = ''
            OR a.actor_id ILIKE '%' || $6 || '%'
            OR COALESCE(st.name, sup.name, co.name, dir.name, adm.name, '') ILIKE '%' || $6 || '%')
          AND ($7 = '' OR a.entity_type = $7)
          AND ($8 = '' OR a.entity_id = $8)
          ${
            chosen
              ? `AND ((a.entity_type = 'student' AND a.entity_id IN ${chosen})
                   OR (a.details->>'student_id') IN ${chosen})`
              : ""
          }
      `,
      [action, actorRole, from, to, search, person, entityType, entityId],
      subject.filters
    );
    // Only the entries the reader may see (services/auditScope.ts).
    const visible = auditVisibilitySql({ role: reader?.role ?? "", id: reader?.id ?? "", scope: currentScope() }, bound.values.length);
    return {
      // "attendance" matches every attendance action; "attendance.approve" one.
      where: bound.text + visible.sql,
      joins: `
        FROM audit_log a
        LEFT JOIN students st ON a.actor_role = 'student' AND st.student_id::text = a.actor_id
        LEFT JOIN supervisors sup ON a.actor_role = 'supervisor' AND sup.supervisor_id::text = a.actor_id
        LEFT JOIN coordinators co ON a.actor_role = 'coordinator' AND co.coordinator_id::text = a.actor_id
        LEFT JOIN directors dir ON a.actor_role = 'director' AND dir.director_id = a.actor_id
        LEFT JOIN system_admins adm ON a.actor_role = 'admin' AND adm.admin_id = a.actor_id
      `,
      values: [...bound.values, ...visible.values],
      summary,
    };
  }

  /** The most entries one export holds. A larger result says so in its last line. */
  const AUDIT_EXPORT_LIMIT = 10_000;

  /** A value as one CSV cell. Text a spreadsheet would run as a formula is made plain text. */
  const csvCell = (value: unknown): string => {
    let cell = value === null || value === undefined ? "" : String(value);
    if (/^[=+\-@\t\r]/.test(cell)) cell = `'${cell}`;
    return /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
  };

  // The filtered entries as a file. Taking a copy out is itself written to
  // the log (services/audit.ts), with the filters used and how many rows.
  app.get("/api/coordinator/audit/export", requireRole(["coordinator", "director", "admin"]), async (req, res) => {
    try {
      const filters = auditFilters(req.query as Record<string, unknown>, (req as AuthedRequest).auth);
      if ("problem" in filters) return res.status(400).json({ message: filters.problem });

      const [entries, total] = await Promise.all([
        pool.query(
          `
          SELECT TO_CHAR(${phSql.wallTime("a.created_at")}, 'YYYY-MM-DD HH24:MI:SS') AS at,
                 a.actor_role, a.actor_id, COALESCE(st.name, sup.name, co.name, dir.name, adm.name, '') AS actor_name,
                 a.action, a.entity_type, a.entity_id, a.details
          ${filters.joins} ${filters.where}
          ORDER BY a.created_at DESC, a.id DESC
          LIMIT ${AUDIT_EXPORT_LIMIT}
          `,
          filters.values
        ),
        pool.query<{ total: string }>(`SELECT COUNT(*) AS total ${filters.joins} ${filters.where}`, filters.values),
      ]);
      const matched = Number(total.rows[0].total);
      const lines = [
        ["When (Philippine time)", "Account kind", "Account ID", "Name", "Action", "Record kind", "Record ID", "Details"],
        ...entries.rows.map((row) => [
          row.at, row.actor_role, row.actor_id, row.actor_name, row.action,
          row.entity_type, row.entity_id,
          row.details && Object.keys(row.details).length > 0 ? JSON.stringify(row.details) : "",
        ]),
        ...(matched > entries.rows.length
          ? [[`Only the newest ${entries.rows.length} of ${matched} matching entries are in this file. Narrow the dates to get the rest.`]]
          : []),
      ];
      const { date } = phClock(new Date());
      res.locals.auditNote = {
        rows: entries.rows.length,
        filters: Object.entries(filters.summary).map(([key, value]) => `${key}=${value}`),
      };
      return res
        .type("text/csv; charset=utf-8")
        .attachment(`internet-audit-log-${date}.csv`)
        // The mark at the start is what makes a spreadsheet read the accents and "ñ" correctly.
        .send(`\uFEFF${lines.map((line) => line.map(csvCell).join(",")).join("\r\n")}\r\n`);
    } catch (error) {
      console.error("EXPORT AUDIT LOG ERROR:", error);
      return res.status(500).json({ message: "Failed to export the audit log." });
    }
  });

  // scope: auditFilters applies auditVisibilitySql (services/auditScope.ts) with the reader's scope; the guarded tables the lint sees are in complaintFor below.
  app.get("/api/coordinator/audit", requireRole(["coordinator", "director", "admin"]), async (req, res) => {
    try {
      const limit = Math.min(Math.max(Number.parseInt(String(req.query.limit ?? ""), 10) || 50, 1), 200);
      const offset = Math.max(Number.parseInt(String(req.query.offset ?? ""), 10) || 0, 0);
      const read = auditFilters(req.query as Record<string, unknown>, (req as AuthedRequest).auth);
      if ("problem" in read) return res.status(400).json({ message: read.problem });
      const { where: filters, joins, values } = read;

      const [entries, total] = await Promise.all([
        pool.query(
          `
          SELECT a.id, a.actor_role, a.actor_id,
                 COALESCE(st.name, sup.name, co.name, dir.name, adm.name) AS actor_name,
                 a.action, a.entity_type, a.entity_id, a.details, a.created_at
          ${joins} ${filters}
          ORDER BY a.created_at DESC, a.id DESC
          LIMIT $${values.length + 1} OFFSET $${values.length + 2}
          `,
          [...values, limit, offset]
        ),
        pool.query(`SELECT COUNT(*) AS total ${joins} ${filters}`, values),
      ]);

      return res.json({
        entries: entries.rows,
        total: Number(total.rows[0].total),
        limit,
        offset,
      });
    } catch (error) {
      console.error("GET AUDIT LOG ERROR:", error);
      return res.status(500).json({ message: "Failed to load the audit log." });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | COMPLAINT REPLIES
  |--------------------------------------------------------------------------
  |
  | A thread on each complaint between whoever filed it and the coordinator,
  | so a follow-up question does not need a second complaint.
  |
  */

  /** Loads a complaint if the caller is allowed to see it. */
  async function complaintFor(
    complaintId: string,
    auth: { role: Role; id: string }
  ): Promise<{
    id: number;
    student_id: string | null;
    reported_student_id: string | null;
    filed_by_supervisor_id: string | null;
    category: string;
  } | null> {
    if (!/^\d+$/.test(complaintId)) return null;
    const result = await pool.query(
      `SELECT id, student_id, reported_student_id, filed_by_supervisor_id, category
       FROM complaints WHERE id = $1`,
      [complaintId]
    );
    const complaint = result.rows[0];
    if (!complaint) return null;
    const allowed =
      auth.role === "coordinator" ||
      (auth.role === "student" && sameId(complaint.student_id, auth.id)) ||
      (auth.role === "supervisor" && sameId(complaint.filed_by_supervisor_id, auth.id));
    return allowed ? complaint : null;
  }

  app.get(
    "/api/complaints/:id/messages",
    requireRole(["student", "supervisor", "coordinator"]),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth!;
        const complaint = await complaintFor(String(req.params.id), auth);
        if (!complaint) {
          return res.status(404).json({ message: "Concern not found." });
        }
        const result = await pool.query(
          `SELECT id, author_role, author_name, message, created_at
           FROM complaint_messages WHERE complaint_id = $1
           ORDER BY created_at, id`,
          [complaint.id]
        );
        // Whoever filed it has now read every reply in it.
        const filer = complaint.student_id ? "student" : "supervisor";
        const filedBy = complaint.student_id ?? complaint.filed_by_supervisor_id;
        if (auth.role === filer && sameId(filedBy, auth.id)) {
          await quietly("COMPLAINT SEEN ERROR", () =>
            pool.query(`UPDATE complaints SET filer_seen_at = NOW() WHERE id = $1`, [complaint.id])
          );
        }
        return res.json({ messages: result.rows });
      } catch (error) {
        console.error("GET COMPLAINT MESSAGES ERROR:", error);
        return res.status(500).json({ message: "Failed to load the conversation." });
      }
    }
  );

  app.post(
    "/api/complaints/:id/messages",
    requireRole(["student", "supervisor", "coordinator"]),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth!;
        const message = text(req.body?.message);
        if (message.length < 2 || message.length > 2000) {
          return res.status(400).json({ message: "Write a message (up to 2000 characters)." });
        }
        const complaint = await complaintFor(String(req.params.id), auth);
        if (!complaint) {
          return res.status(404).json({ message: "Concern not found." });
        }

        const accounts = {
          student: { table: "students", idColumn: "student_id" },
          supervisor: { table: "supervisors", idColumn: "supervisor_id" },
          coordinator: { table: "coordinators", idColumn: "coordinator_id" },
        }[auth.role];
        const author = await pool.query<{ name: string }>(
          `SELECT name FROM ${accounts.table} WHERE ${accounts.idColumn} = $1`,
          [auth.id]
        );

        const result = await pool.query(
          `
          INSERT INTO complaint_messages
            (complaint_id, author_role, author_id, author_name, message)
          VALUES ($1, $2, $3, $4, $5)
          RETURNING id, author_role, author_name, message, created_at
          `,
          [complaint.id, auth.role, auth.id, author.rows[0]?.name || null, message]
        );

        await quietly("COMPLAINT REPLY NOTIFICATION ERROR", async () => {
          if (auth.role === "coordinator") {
            await createNotification({
              studentId: complaint.student_id,
              supervisorId: complaint.student_id ? null : complaint.filed_by_supervisor_id,
              entity: { type: "complaint", id: complaint?.id },
              title: "Reply on your concern",
              message: `The OJT coordinator replied about your ${complaint.category} concern.`,
              type: "info",
            });
          } else {
            // Plan B final review C1/I1: the coordinators of the trainee it is about or, naming none, of the supervisor who filed it.
            const about = complaint.student_id ?? complaint.reported_student_id;
            const audience: CoordinatorAudience | null = about
              ? { studentId: String(about) }
              : complaint.filed_by_supervisor_id
                ? { supervisorId: String(complaint.filed_by_supervisor_id) }
                : null;
            if (audience) await notifyCoordinators(audience, {
              entity: { type: "complaint", id: complaint?.id },
              title: "Reply on a concern",
              message: `${author.rows[0]?.name || "The filer"} replied about a ${complaint.category} concern.`,
              type: "warning",
            });
          }
        });

        if (auth.role === "student") await markActed(pool, String(auth.id), { entity: { type: "complaint", id: req.params.id } });
        return res.status(201).json({ message: "Reply sent.", reply: result.rows[0] });
      } catch (error) {
        console.error("POST COMPLAINT MESSAGE ERROR:", error);
        return res.status(500).json({ message: "Failed to send the reply." });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | HOLIDAYS
  |--------------------------------------------------------------------------
  |
  | Days nobody is expected to report. The coordinator keeps the list, one
  | holiday per date; everyone signed in can read it, and the schedule and
  | the Daily Time Record show it. A holiday does not stop anyone timing in:
  | some companies work through them, and those hours still count.
  |
  */

  function readHoliday(body: unknown): { holiday: { date: string; name: string } } | { problem: string } {
    const input = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const date = text(input.date);
    const name = text(input.name);
    if (!DATE_PATTERN.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
      return { problem: "A holiday needs a date, written as YYYY-MM-DD." };
    }
    if (name.length < 2 || name.length > 100) {
      return { problem: "Give the holiday a name (2 to 100 characters)." };
    }
    return { holiday: { date, name } };
  }

  const HOLIDAY_COLUMNS = `h.id, TO_CHAR(h.holiday_date, 'YYYY-MM-DD') AS date, h.name`;

  app.get(
    "/api/holidays",
    requireRole(["student", "supervisor", "coordinator"]),
    async (_req, res) => {
      try {
        const result = await pool.query(
          `SELECT ${HOLIDAY_COLUMNS} FROM holidays h ORDER BY h.holiday_date, h.id`
        );
        return res.json({ holidays: result.rows });
      } catch (error) {
        console.error("GET HOLIDAYS ERROR:", error);
        return res.status(500).json({ message: "Failed to load the holidays." });
      }
    }
  );

  app.post("/api/coordinator/holidays", requireCoordinator, async (req, res) => {
    try {
      const read = readHoliday(req.body);
      if ("problem" in read) return res.status(400).json({ message: read.problem });
      const result = await pool.query(
        `INSERT INTO holidays AS h (holiday_date, name, created_by) VALUES ($1, $2, $3)
         ON CONFLICT (holiday_date) DO NOTHING
         RETURNING ${HOLIDAY_COLUMNS}`,
        [read.holiday.date, read.holiday.name, (req as AuthedRequest).auth!.id]
      );
      if (result.rows.length === 0) {
        return res.status(409).json({ message: "There is already a holiday on that date." });
      }
      projectionsChanged(pool, "all", "holiday");
      return res.status(201).json({ message: "Holiday added.", holiday: result.rows[0] });
    } catch (error) {
      console.error("CREATE HOLIDAY ERROR:", error);
      return res.status(500).json({ message: "Failed to add the holiday." });
    }
  });

  app.put("/api/coordinator/holidays/:id", requireCoordinator, async (req, res) => {
    try {
      if (!/^\d{1,9}$/.test(String(req.params.id))) {
        return res.status(404).json({ message: "Holiday not found." });
      }
      const read = readHoliday(req.body);
      if ("problem" in read) return res.status(400).json({ message: read.problem });
      const taken = await pool.query(
        `SELECT 1 FROM holidays WHERE holiday_date = $2 AND id <> $1`,
        [Number(req.params.id), read.holiday.date]
      );
      if (taken.rows.length > 0) {
        return res.status(409).json({ message: "There is already a holiday on that date." });
      }
      const result = await pool.query(
        `UPDATE holidays h SET holiday_date = $2, name = $3 WHERE h.id = $1
         RETURNING ${HOLIDAY_COLUMNS}`,
        [Number(req.params.id), read.holiday.date, read.holiday.name]
      );
      if (result.rows.length === 0) return res.status(404).json({ message: "Holiday not found." });
      projectionsChanged(pool, "all", "holiday");
      return res.json({ message: "Holiday updated.", holiday: result.rows[0] });
    } catch (error) {
      console.error("UPDATE HOLIDAY ERROR:", error);
      return res.status(500).json({ message: "Failed to update the holiday." });
    }
  });

  app.delete("/api/coordinator/holidays/:id", requireCoordinator, async (req, res) => {
    try {
      if (!/^\d{1,9}$/.test(String(req.params.id))) {
        return res.status(404).json({ message: "Holiday not found." });
      }
      const auth = (req as AuthedRequest).auth!;
      const result = await pool.query(
        deleteKeeping({
          table: "holidays",
          alias: "h",
          where: `WHERE h.id = $1`,
          select: HOLIDAY_COLUMNS,
          actor: ["$2", "$3"],
        }),
        [Number(req.params.id), auth.role, auth.id]
      );
      if (result.rows.length === 0) return res.status(404).json({ message: "Holiday not found." });
      projectionsChanged(pool, "all", "holiday");
      return res.json({ message: "Holiday removed.", holiday: result.rows[0] });
    } catch (error) {
      console.error("DELETE HOLIDAY ERROR:", error);
      return res.status(500).json({ message: "Failed to remove the holiday." });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | WEEKLY JOURNAL
  |--------------------------------------------------------------------------
  |
  | On screen this is the "weekly report"; the table and the routes keep the
  | name it had first. Its four parts: what I did (activities), what I
  | learned (learnings), problems encountered (challenges), and solutions
  | tried or identified (solutions, added in migration 039, optional).
  |
  | Once a week a student writes what they did and what they learned. The
  | entry is kept under the Monday its week starts on, one per week. Their
  | supervisor marks it reviewed, or returns it with a note saying what to
  | add; a returned entry can be edited and sent again. A reviewed entry is
  | closed. The coordinator reads them on the student's record.
  |
  */

  /** The Monday of the week a date falls in. */
  function mondayOf(date: string): string {
    const day = new Date(`${date}T00:00:00Z`).getUTCDay();
    return shiftDate(date, -((day + 6) % 7));
  }

  function readJournal(
    body: unknown
  ):
    | {
        journal: {
          activities: string;
          learnings: string;
          challenges: string | null;
          solutions: string | null;
          /** False for a form that does not know the field: what is saved is then left alone. */
          solutionsSent: boolean;
        };
      }
    | { problem: string } {
    const input = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    for (const key of ["activities", "learnings", "challenges", "solutions"]) {
      if (input[key] !== undefined && input[key] !== null && typeof input[key] !== "string") {
        return { problem: "Write each part of the report as text." };
      }
    }
    const solutions = text(input.solutions);
    if (solutions.length > JOURNAL_MAX) {
      return { problem: `Keep the solutions you tried to ${JOURNAL_MAX} characters.` };
    }
    const activities = text(input.activities);
    const learnings = text(input.learnings);
    const challenges = text(input.challenges);
    if (activities.length < JOURNAL_MIN || activities.length > JOURNAL_MAX) {
      return { problem: `Say what you did this week in ${JOURNAL_MIN} to ${JOURNAL_MAX} characters.` };
    }
    if (learnings.length < JOURNAL_MIN || learnings.length > JOURNAL_MAX) {
      return { problem: `Say what you learned this week in ${JOURNAL_MIN} to ${JOURNAL_MAX} characters.` };
    }
    if (challenges.length > JOURNAL_MAX) {
      return { problem: `Keep the problems you met to ${JOURNAL_MAX} characters.` };
    }
    return {
      journal: {
        activities,
        learnings,
        challenges: challenges || null,
        solutions: solutions || null,
        solutionsSent: Object.prototype.hasOwnProperty.call(input, "solutions"),
      },
    };
  }

  app.get("/api/journals/student/:studentId", requireRole("student"), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      if (!sameId(auth.id, req.params.studentId)) {
        return res.status(403).json({ message: "You can only read your own weekly report." });
      }
      const result = await pool.query(
        `SELECT ${JOURNAL_COLUMNS} FROM journals j WHERE j.student_id = $1
         ORDER BY j.week_start DESC LIMIT 200`,
        [auth.id]
      );
      return res.json({
        journals: result.rows,
        current_week_start: mondayOf(phToday()),
        limits: { min: JOURNAL_MIN, max: JOURNAL_MAX },
      });
    } catch (error) {
      console.error("GET JOURNALS ERROR:", error);
      return res.status(500).json({ message: "Failed to load your weekly reports." });
    }
  });

  // Writes the entry for one week, or changes it while it is still open.
  app.put(
    "/api/journals/student/:studentId/:weekStart",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth!;
        if (!sameId(auth.id, req.params.studentId)) {
          return res.status(403).json({ message: "You can only write your own weekly report." });
        }
        const week = String(req.params.weekStart);
        if (!DATE_PATTERN.test(week) || Number.isNaN(Date.parse(`${week}T00:00:00Z`))) {
          return res.status(400).json({ message: "Name the week by its Monday, written as YYYY-MM-DD." });
        }
        if (mondayOf(week) !== week) {
          return res.status(400).json({ message: "A report's week starts on a Monday." });
        }
        if (week > mondayOf(phToday())) {
          return res.status(400).json({ message: "That week has not started yet." });
        }
        const read = readJournal(req.body);
        if ("problem" in read) return res.status(400).json({ message: read.problem });

        const existing = await pool.query<{ status: string }>(
          `SELECT status FROM journals WHERE student_id = $1 AND week_start = $2`,
          [auth.id, week]
        );
        const before = existing.rows[0]?.status;
        if (before === "Reviewed") {
          return res.status(409).json({
            message: "Your supervisor has already reviewed this week's report, so it can no longer be changed.",
          });
        }

        // The status check is repeated in the statement, in case the
        // supervisor reviews the entry at the same moment.
        const result = await pool.query(
          `
          INSERT INTO journals AS j (student_id, week_start, activities, learnings, challenges, solutions)
          VALUES ($1, $2, $3, $4, $5, $6)
          ON CONFLICT (student_id, week_start) DO UPDATE
            SET activities = EXCLUDED.activities,
                learnings = EXCLUDED.learnings,
                challenges = EXCLUDED.challenges,
                solutions = CASE WHEN $7::boolean THEN EXCLUDED.solutions ELSE j.solutions END,
                status = 'Submitted',
                review_notes = CASE WHEN j.status = 'Returned' THEN j.review_notes ELSE NULL END,
                reviewed_at = NULL,
                reviewed_by_supervisor_id = NULL,
                submitted_at = CASE WHEN j.status = 'Returned' THEN NOW() ELSE j.submitted_at END,
                updated_at = NOW()
            WHERE j.status <> 'Reviewed'
          RETURNING ${JOURNAL_COLUMNS}
          `,
          [
            auth.id,
            week,
            read.journal.activities,
            read.journal.learnings,
            read.journal.challenges,
            read.journal.solutions,
            read.journal.solutionsSent,
          ]
        );
        if (result.rows.length === 0) {
          return res.status(409).json({
            message: "Your supervisor has already reviewed this week's report, so it can no longer be changed.",
          });
        }
        const journal = result.rows[0];

        // The supervisor hears when there is something new to read: a first
        // entry, or one sent again after they returned it. Not on each edit.
        if (!before || before === "Returned") {
          await quietly("JOURNAL SUBMITTED NOTIFICATION ERROR", async () => {
            const owner = await pool.query<{ name: string; supervisor_id: string | null }>(
              `SELECT name, supervisor_id FROM students WHERE student_id = $1`,
              [auth.id]
            );
            if (!owner.rows[0]?.supervisor_id) return;
            await createNotification({
              supervisorId: owner.rows[0].supervisor_id,
              entity: { type: "journal", id: journal.id },
              title: before ? "Weekly report submitted again" : "Weekly report submitted",
              message: `${owner.rows[0].name} ${before ? "revised" : "wrote"} their weekly report for the week of ${week}.`,
              type: "info",
            });
          });
        }

        await markActed(pool, String(auth.id), { entity: { type: "journal", id: journal.id }, titles: ["Weekly report returned"] });
        return res.status(before ? 200 : 201).json({
          message: before ? "Weekly report updated." : "Weekly report submitted.",
          journal,
        });
      } catch (error) {
        console.error("SAVE JOURNAL ERROR:", error);
        return res.status(500).json({ message: "Failed to save the weekly report." });
      }
    }
  );

  app.get("/api/journals/supervisor", requireRole("supervisor"), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      const result = await pool.query(
        `
        SELECT ${JOURNAL_COLUMNS}, s.name AS student_name
        FROM journals j
        INNER JOIN students s ON s.student_id = j.student_id
        WHERE s.supervisor_id = $1
          AND s.is_active = TRUE
        ORDER BY CASE WHEN j.status = 'Submitted' THEN 0 ELSE 1 END, j.week_start DESC, j.id DESC
        LIMIT 500
        `,
        [auth.id]
      );
      return res.json({ journals: result.rows });
    } catch (error) {
      console.error("GET SUPERVISOR JOURNALS ERROR:", error);
      return res.status(500).json({ message: "Failed to load the weekly reports." });
    }
  });

  app.patch("/api/journals/:id/review", requireRole("supervisor"), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      const status = req.body?.status;
      const notes = text(req.body?.notes);
      if (!/^\d{1,9}$/.test(String(req.params.id))) {
        return res.status(404).json({ message: "Weekly report not found." });
      }
      // Iteration 12: decided by someone else since it was opened? Say so, with how it is now.
      const stale = await staleDecision(pool, "journal", String(req.params.id), req.body, auth);
      if (stale) return res.status(409).json(stale);
      // "Submitted" withdraws a decision made by mistake.
      if (status !== "Reviewed" && status !== "Returned" && status !== "Submitted") {
        return res.status(400).json({ message: "Status must be Reviewed, Returned, or Submitted." });
      }
      if (status === "Returned" && !notes) {
        return res.status(400).json({
          message: "Say what the intern should add or change before returning the report.",
        });
      }
      if (notes.length > 1000) {
        return res.status(400).json({ message: "Keep the note to 1000 characters." });
      }

      const result = await pool.query(
        `
        UPDATE journals j
        SET status = $1::text,
            review_notes = CASE WHEN $1::text = 'Submitted' THEN NULL ELSE $2::text END,
            reviewed_by_supervisor_id = CASE WHEN $1::text = 'Submitted' THEN NULL ELSE $4::text END,
            reviewed_at = CASE WHEN $1::text = 'Submitted' THEN NULL ELSE NOW() END,
            updated_at = NOW()
        FROM students s
        WHERE j.id = $3
          AND s.student_id = j.student_id
          AND s.supervisor_id = $4::text
          -- A decision applies to a waiting journal; an undo to a decided one.
          AND (($1::text = 'Submitted') <> (j.status = 'Submitted'))
        RETURNING ${JOURNAL_COLUMNS}
        `,
        [status, notes || null, Number(req.params.id), auth.id]
      );
      if (result.rows.length === 0) {
        const current = await pool.query(
          `SELECT 1 FROM journals j JOIN students s ON s.student_id = j.student_id
           WHERE j.id = $1 AND s.supervisor_id = $2`,
          [Number(req.params.id), auth.id]
        );
        if (current.rows.length > 0) {
          return res.status(409).json({
            message:
              status === "Submitted"
                ? "This report is already waiting for review."
                : "This report was already reviewed.",
          });
        }
        return res.status(404).json({ message: "Weekly report not found." });
      }

      const journal = result.rows[0];
      await quietly("JOURNAL REVIEW NOTIFICATION ERROR", () =>
        createNotification({
          studentId: journal.student_id,
          entity: { type: "journal", id: journal.id },
          link: "/journal",
          title:
            status === "Reviewed"
              ? "Weekly report reviewed"
              : status === "Returned"
                ? "Weekly report returned"
                : "Weekly report back under review",
          message:
            status === "Reviewed"
              ? `Your supervisor reviewed your weekly report for the week of ${journal.week_start}.${notes ? ` Note: ${notes}` : ""}`
              : status === "Returned"
                ? `Your supervisor returned your weekly report for the week of ${journal.week_start}. Note: ${notes}`
                : `The decision on your weekly report for the week of ${journal.week_start} was withdrawn. It is waiting to be reviewed again.`,
          type: "info",
        })
      );

      return res.json({ message: "Weekly report reviewed.", journal });
    } catch (error) {
      console.error("REVIEW JOURNAL ERROR:", error);
      return res.status(500).json({ message: "Failed to review the weekly report." });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | COMPLETION CHECKLIST (student)
  |--------------------------------------------------------------------------
  |
  | What still stands between a student and the end of their OJT, worked
  | out here so the page and the request below can never disagree:
  |
  |   hours       verified hours have reached the requirement
  |   attendance  no log is still open or waiting for the supervisor
  |   documents   every active requirement has an approved file
  |   tasks       no task is unfinished or waiting for review
  |   evaluation  the supervisor has submitted the final evaluation
  |   feedback    the student has given feedback about the company
  |
  | When all six are done the student may ask the coordinator, once, to
  | review their record. Asking changes nothing else: the coordinator still
  | decides.
  |
  */

  type ChecklistItem = { key: string; done: boolean; detail: string };

  async function completionChecklist(studentId: string): Promise<{
    items: ChecklistItem[];
    ready: boolean;
    requested_at: string | null;
    name: string;
    /** Phase 2.5: the coordinator's decision on the request. */
    decision: { approved_at: string | null; approved_by: string | null; returned_at: string | null; return_note: string | null };
  } | null> {
    const result = await pool.query<{
      name: string;
      required_hours: number | null;
      completion_requested_at: string | null;
      approved_at: string | null;
      approved_by: string | null;
      returned_at: string | null;
      return_note: string | null;
      hours: string;
      waiting_logs: number;
      requirements: number;
      approved: number;
      open_tasks: number;
      supervisor_evaluations: number;
      own_feedback: number;
    }>(
      `
      SELECT s.name, s.required_hours, s.completion_requested_at,
        s.completion_approved_at AS approved_at, s.completion_approved_by_name AS approved_by,
        s.completion_returned_at AS returned_at, s.completion_return_note AS return_note,
        (SELECT COALESCE(SUM(a.hours), 0) FROM attendance a
          WHERE a.student_id = s.student_id AND a.status = 'Verified') AS hours,
        (SELECT COUNT(*)::int FROM attendance a
          WHERE a.student_id = s.student_id
            AND (a.status = 'Pending' OR a.time_out IS NULL)) AS waiting_logs,
        (SELECT COUNT(*)::int FROM ojt_requirements r
          WHERE r.is_active = TRUE AND ${oneOff("r")} AND ${appliesTo("r", "s")}) AS requirements,
        (SELECT COUNT(*)::int FROM ojt_requirements r
          WHERE r.is_active = TRUE AND ${oneOff("r")} AND ${appliesTo("r", "s")} AND EXISTS (
            SELECT 1 FROM documents d
            WHERE d.student_id = s.student_id AND d.doc_type = r.name AND d.status = 'Approved'
          )) AS approved,
        (SELECT COUNT(*)::int FROM tasks t
          WHERE t.student_id = s.student_id
            AND t.status IN ('Pending', 'In Progress', 'Submitted')
            AND ${released("t.")}) AS open_tasks,
        (SELECT COUNT(*)::int FROM final_evaluations e
          WHERE e.student_id = s.student_id) AS supervisor_evaluations,
        (SELECT COUNT(*)::int FROM evaluations e
          WHERE e.evaluator_type = 'student' AND e.evaluator_id = s.student_id) AS own_feedback
      FROM students s WHERE s.student_id = $1
      `,
      [studentId]
    );
    const row = result.rows[0];
    if (!row) return null;

    const hours = Math.round(Number(row.hours) * 100) / 100;
    const required = Number(row.required_hours) || 0;
    const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
    const items: ChecklistItem[] = [
      {
        key: "hours",
        done: required > 0 && hours >= required,
        detail:
          required > 0
            ? `${hours} of ${required} required hours verified.`
            : "Your coordinator has not set your required hours yet.",
      },
      {
        key: "attendance",
        done: row.waiting_logs === 0,
        detail:
          row.waiting_logs === 0
            ? "No log is open or waiting for your supervisor."
            : `${count(row.waiting_logs, "log is", "logs are")} still open or waiting for your supervisor.`,
      },
      {
        key: "documents",
        done: row.approved >= row.requirements,
        detail:
          row.requirements === 0
            ? "No documents are required."
            : `${row.approved} of ${count(row.requirements, "required document", "required documents")} approved.`,
      },
      {
        key: "tasks",
        done: row.open_tasks === 0,
        detail:
          row.open_tasks === 0
            ? "No task is unfinished or waiting for review."
            : `${count(row.open_tasks, "task is", "tasks are")} unfinished or waiting for review.`,
      },
      {
        key: "evaluation",
        done: row.supervisor_evaluations > 0,
        detail:
          row.supervisor_evaluations > 0
            ? "Your supervisor has submitted your final evaluation."
            : "Your supervisor has not submitted your final evaluation yet.",
      },
      {
        key: "feedback",
        done: row.own_feedback > 0,
        detail:
          row.own_feedback > 0
            ? "You have rated your company."
            : "You have not rated your company yet.",
      },
    ];
    return {
      items,
      ready: items.every((item) => item.done),
      requested_at: row.completion_requested_at,
      name: row.name,
      decision: { approved_at: row.approved_at, approved_by: row.approved_by, returned_at: row.returned_at, return_note: row.return_note },
    };
  }

  app.get("/api/students/:studentId/completion", requireRole("student"), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      if (!sameId(auth.id, req.params.studentId)) {
        return res.status(403).json({ message: "You can only see your own checklist." });
      }
      const checklist = await completionChecklist(auth.id);
      if (!checklist) return res.status(404).json({ message: "Student not found." });
      return res.json({
        items: checklist.items,
        ready: checklist.ready,
        requested_at: checklist.requested_at,
        ...checklist.decision,
      });
    } catch (error) {
      console.error("COMPLETION CHECKLIST ERROR:", error);
      return res.status(500).json({ message: "Failed to load your completion checklist." });
    }
  });

  app.post(
    "/api/students/:studentId/completion/request",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth!;
        if (!sameId(auth.id, req.params.studentId)) {
          return res.status(403).json({ message: "You can only ask for your own review." });
        }
        const checklist = await completionChecklist(auth.id);
        if (!checklist) return res.status(404).json({ message: "Student not found." });
        if (checklist.requested_at) {
          return res.status(409).json({
            message: "You have already asked for a completion review.",
            requested_at: checklist.requested_at,
          });
        }
        if (!checklist.ready) {
          const left = checklist.items.filter((item) => !item.done).length;
          return res.status(400).json({
            message: `${left} ${left === 1 ? "thing is" : "things are"} still left on your checklist. Finish ${left === 1 ? "it" : "them"} before asking for a review.`,
          });
        }
        // Only the first request sets the time, whatever arrives together.
        const saved = await pool.query<{ completion_requested_at: string }>(
          `UPDATE students SET completion_requested_at = NOW()
           WHERE student_id = $1 AND completion_requested_at IS NULL
           RETURNING completion_requested_at`,
          [auth.id]
        );
        if (saved.rows.length === 0) {
          return res.status(409).json({ message: "You have already asked for a completion review." });
        }
        await quietly("COMPLETION REQUEST NOTIFICATION ERROR", () =>
          notifyCoordinators({ studentId: String(auth.id) }, {
            entity: { type: "student", id: auth.id },
            title: "Completion review requested",
            message: `${checklist.name} has finished everything on their completion checklist and asks you to review their record.`,
            type: "info",
          })
        );
        return res.status(201).json({
          message: "Your coordinator has been asked to review your record.",
          requested_at: saved.rows[0].completion_requested_at,
        });
      } catch (error) {
        console.error("COMPLETION REQUEST ERROR:", error);
        return res.status(500).json({ message: "Failed to send the request." });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | PRIVACY: THE NOTICE, CONSENT, AND "DOWNLOAD MY DATA" (student)
  |--------------------------------------------------------------------------
  |
  | The notice and its version come from services/privacy.ts. A student
  | agrees to one version; when the notice changes they are asked again.
  | The export is everything the system holds that is theirs, as one file.
  |
  */

  app.get("/api/students/:studentId/privacy", requireRole("student"), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      if (!sameId(auth.id, req.params.studentId)) {
        return res.status(403).json({ message: "You can only see your own privacy settings." });
      }
      const result = await pool.query<{ privacy_consent_at: string | null; privacy_consent_version: string | null }>(
        `SELECT privacy_consent_at, privacy_consent_version FROM students WHERE student_id = $1`,
        [auth.id]
      );
      if (result.rows.length === 0) return res.status(404).json({ message: "Student not found." });
      const row = result.rows[0];
      return res.json({
        notice: PRIVACY_NOTICE,
        consent_at: row.privacy_consent_at,
        consent_version: row.privacy_consent_version,
        // Agreed to the notice as it stands now.
        current: hasCurrentConsent(row.privacy_consent_version),
      });
    } catch (error) {
      console.error("GET PRIVACY ERROR:", error);
      return res.status(500).json({ message: "Failed to load the privacy notice." });
    }
  });

  app.post(
    "/api/students/:studentId/privacy/consent",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth!;
        if (!sameId(auth.id, req.params.studentId)) {
          return res.status(403).json({ message: "You can only agree for yourself." });
        }
        // The version read is sent back, so nobody agrees to wording they were not shown.
        if (req.body?.version !== PRIVACY_NOTICE.version) {
          return res.status(409).json({
            message: "The privacy notice has changed. Read it again before agreeing.",
          });
        }
        // The first agreement to a version keeps its time.
        const result = await pool.query<{ privacy_consent_at: string; privacy_consent_version: string }>(
          `UPDATE students
           SET privacy_consent_at = CASE
                 WHEN privacy_consent_version IS NOT DISTINCT FROM $2 AND privacy_consent_at IS NOT NULL
                 THEN privacy_consent_at ELSE NOW() END,
               privacy_consent_version = $2
           WHERE student_id = $1
           RETURNING privacy_consent_at, privacy_consent_version`,
          [auth.id, PRIVACY_NOTICE.version]
        );
        if (result.rows.length === 0) return res.status(404).json({ message: "Student not found." });
        return res.json({
          message: "Thank you. Your agreement has been recorded.",
          consent_at: result.rows[0].privacy_consent_at,
          consent_version: result.rows[0].privacy_consent_version,
          current: true,
        });
      } catch (error) {
        console.error("PRIVACY CONSENT ERROR:", error);
        return res.status(500).json({ message: "Failed to record your agreement." });
      }
    }
  );

  app.get("/api/students/:studentId/data-export", requireRole("student"), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      if (!sameId(auth.id, req.params.studentId)) {
        return res.status(403).json({ message: "You can only download your own data." });
      }
      const mine = (sql: string) => pool.query(sql, [auth.id]).then((result) => result.rows);
      const [profile, attendance, absences, tasks, documents, journals, finalEvaluation, certifications, signatures, evaluations, complaints,
        complaintMessages, schedule, notifications, tasksWorkedOn, weeklyItems, notificationChoices, pictures] = await Promise.all([
        mine(`SELECT * FROM students WHERE student_id = $1`),
        mine(`SELECT * FROM attendance WHERE student_id = $1 ORDER BY date, id`),
        mine(`SELECT * FROM absences WHERE student_id = $1 ORDER BY date, id`),
        mine(`SELECT * FROM tasks WHERE student_id = $1 AND ${released()} ORDER BY created_at, id`),
        mine(`SELECT * FROM documents WHERE student_id = $1 ORDER BY uploaded_at, id`),
        mine(`SELECT * FROM journals WHERE student_id = $1 ORDER BY week_start`),
        mine(`SELECT * FROM final_evaluations WHERE student_id = $1`),
        mine(`SELECT * FROM dtr_certifications WHERE student_id = $1 ORDER BY month`),
        // Iteration 20: the signatures drawn, without the image files (each is in the Time Record).
        mine(`SELECT id, svg_paths, sha256, width, height, created_at, revoked_at FROM student_signatures WHERE student_id = $1 ORDER BY id`),
        // Evaluations of the student, and the ones the student wrote.
        mine(`SELECT * FROM evaluations
              WHERE student_id = $1 OR (evaluator_type = 'student' AND evaluator_id = $1)
              ORDER BY created_at, id`),
        // Concerns the student reported; not ones other people reported.
        mine(`SELECT * FROM complaints WHERE student_id = $1 ORDER BY created_at, id`),
        mine(`SELECT m.* FROM complaint_messages m
              JOIN complaints c ON c.id = m.complaint_id
              WHERE c.student_id = $1 ORDER BY m.created_at, m.id`),
        mine(`SELECT * FROM ojt_schedule WHERE student_id = $1 AND is_active = TRUE ORDER BY id`),
        mine(`SELECT * FROM notifications WHERE student_id = $1 ORDER BY created_at, id`),
        // The tasks the student said they worked on, day by day.
        mine(`SELECT a.date, at.attendance_id, at.task_id, t.title AS task, at.created_at
              FROM attendance_tasks at
              JOIN attendance a ON a.id = at.attendance_id
              LEFT JOIN tasks t ON t.id = at.task_id
              WHERE a.student_id = $1 ORDER BY a.date, at.task_id`),
        // Each week's item of a requirement that is handed in weekly.
        mine(`SELECT i.id, r.name AS requirement, i.student_id, i.period_start, i.due_date, i.document_id, i.status, i.created_at
              FROM deliverable_items i
              LEFT JOIN ojt_requirements r ON r.id = i.requirement_id
              WHERE i.student_id = $1 ORDER BY i.period_start, i.id`),
        mine(`SELECT category, push, email, updated_at FROM notification_preferences
              WHERE role = 'student' AND account_id = $1 ORDER BY category`),
        // Pictures the student attached to their own entries, listed, not included.
        mine(`SELECT id, owner_type, owner_id, mime_type, size_bytes, width, height, caption, created_at, removed_at
              FROM attachments WHERE student_id = $1 AND uploaded_by_role = 'student' ORDER BY created_at, id`),
      ]);
      if (profile.length === 0) return res.status(404).json({ message: "Student not found." });

      // Never the password, nor what only the sign-in machinery uses.
      const { password: _password, auth_version: _version, must_change_password: _must, ...account } =
        profile[0] as Record<string, unknown>;

      const today = phToday();
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="internet-my-data-${today}.json"`
      );
      return res.json({
        about:
          "Everything INTERNet holds that is yours, as of the date below. Photos and uploaded files are listed by name; open them in the app to see them.",
        exported_on: today,
        account,
        attendance,
        absences,
        tasks,
        documents,
        journals,
        evaluations,
        final_evaluation: finalEvaluation[0] ?? null,
        time_record_certifications: certifications,
        // An image of the trainee's handwriting, as stroke paths: not a cryptographic signature.
        signatures,
        complaints,
        complaint_messages: complaintMessages,
        schedule,
        notifications,
        tasks_worked_on: tasksWorkedOn,
        weekly_requirement_items: weeklyItems,
        notification_choices: notificationChoices,
        pictures,
      });
    } catch (error) {
      console.error("DATA EXPORT ERROR:", error);
      return res.status(500).json({ message: "Failed to prepare your data." });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | TIME RECORD CERTIFICATION (supervisor)
  |--------------------------------------------------------------------------
  |
  | Once a month's logs are all settled, the supervisor certifies that
  | month of the Daily Time Record. The printed record then carries their
  | name, the date, and the hours certified. One per student per month;
  | the supervisor can withdraw it (to certify again after a correction).
  |
  | A month can be certified only when it has at least one log and none of
  | its logs is still open or waiting for a decision.
  |
  */

  const DTR_COLUMNS = `
    c.id, c.student_id, c.month, c.certified_by, c.certified_by_name,
    c.verified_hours::float AS verified_hours, c.days_logged, c.certified_at, c.trainee_signature_id
  `;

  app.get(
    "/api/dtr-certifications/:studentId",
    requireRole(["student", "supervisor", "coordinator"]),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth!;
        const id = String(req.params.studentId);
        if (auth.role === "student" && !sameId(auth.id, id)) {
          return res.status(403).json({ message: "You can only see your own time record." });
        }
        if (auth.role === "supervisor") {
          const assigned = await pool.query(
            `SELECT 1 FROM students WHERE student_id = $1 AND supervisor_id = $2`,
            [id, auth.id]
          );
          if (assigned.rows.length === 0) {
            return res.status(403).json({ message: "You can only view your own interns." });
          }
        }
        const result = await pool.query(
          `SELECT ${DTR_COLUMNS} FROM dtr_certifications c WHERE c.student_id = $1 ORDER BY c.month DESC`,
          [id]
        );
        return res.json({ certifications: result.rows });
      } catch (error) {
        console.error("GET DTR CERTIFICATIONS ERROR:", error);
        return res.status(500).json({ message: "Failed to load the certifications." });
      }
    }
  );

  app.post("/api/dtr-certifications", requireRole("supervisor"), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      const studentId = text(req.body?.student_id);
      const month = text(req.body?.month);
      if (!studentId) return res.status(400).json({ message: "Choose the intern." });
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
        return res.status(400).json({ message: "Name the month as YYYY-MM." });
      }
      if (month > phToday().slice(0, 7)) {
        return res.status(400).json({ message: "That month has not started yet." });
      }
      const owner = await pool.query<{ name: string; supervisor_name: string }>(
        `SELECT s.name, sup.name AS supervisor_name
         FROM students s JOIN supervisors sup ON sup.supervisor_id = s.supervisor_id
         WHERE s.student_id = $1 AND s.supervisor_id = $2`,
        [studentId, auth.id]
      );
      if (owner.rows.length === 0) {
        return res.status(403).json({ message: "You can only certify your own interns' records." });
      }
      const refusal = await signingRefusalFor(auth.id, "dtr", "certify this time record");
      if (refusal) return res.status(403).json({ code: "SIGNING_BLOCKED", message: refusal });

      const logs = await pool.query<{ total: number; unsettled: number; verified_hours: number }>(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status = 'Pending' OR time_out IS NULL)::int AS unsettled,
                COALESCE(SUM(hours) FILTER (WHERE status = 'Verified'), 0)::float AS verified_hours
         FROM attendance
         WHERE student_id = $1 AND TO_CHAR(date, 'YYYY-MM') = $2`,
        [studentId, month]
      );
      const { total, unsettled, verified_hours: verifiedHours } = logs.rows[0];
      if (total === 0) {
        return res.status(409).json({ message: "There are no logs in that month to certify." });
      }
      if (unsettled > 0) {
        return res.status(409).json({
          message: `${unsettled} ${unsettled === 1 ? "log in that month is" : "logs in that month are"} still open or waiting for your decision. Settle ${unsettled === 1 ? "it" : "them"} first.`,
        });
      }

      // The trainee's signature as it is now goes with the certified month (migration 067).
      const signed = await pool.query<{ id: number }>(
        `SELECT id FROM student_signatures WHERE student_id = $1 AND revoked_at IS NULL ORDER BY id DESC LIMIT 1`,
        [studentId]
      );
      const result = await pool.query(
        `INSERT INTO dtr_certifications AS c
           (student_id, month, certified_by, certified_by_name, verified_hours, days_logged, trainee_signature_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (student_id, month) DO NOTHING
         RETURNING ${DTR_COLUMNS}`,
        [studentId, month, auth.id, owner.rows[0].supervisor_name, verifiedHours, total, signed.rows[0]?.id ?? null]
      );
      if (result.rows.length === 0) {
        return res.status(409).json({ message: "That month is already certified." });
      }
      await quietly("DTR CERTIFIED NOTIFICATION ERROR", () =>
        createNotification({
          studentId,
          link: "/time-record",
          title: "Time record certified",
          message: `${owner.rows[0].supervisor_name} certified your time record for ${month}: ${verifiedHours} verified hours.`,
          type: "attendance",
        })
      );
      return res.status(201).json({ message: "Time record certified.", certification: result.rows[0] });
    } catch (error) {
      console.error("CERTIFY DTR ERROR:", error);
      return res.status(500).json({ message: "Failed to certify the time record." });
    }
  });

  // Withdrawn by the supervisor who can certify it, for example to certify
  // again after correcting a log.
  app.delete("/api/dtr-certifications/:id", requireRole("supervisor"), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      if (!/^\d{1,9}$/.test(String(req.params.id))) {
        return res.status(404).json({ message: "Certification not found." });
      }
      const result = await pool.query(
        deleteKeeping({
          table: "dtr_certifications",
          alias: "c",
          where: `
            USING students s
            WHERE c.id = $1 AND s.student_id = c.student_id AND s.supervisor_id = $2`,
          select: DTR_COLUMNS,
          actor: ["$3", "$4"],
        }),
        [Number(req.params.id), auth.id, auth.role, auth.id]
      );
      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Certification not found." });
      }
      return res.json({ message: "Certification withdrawn.", certification: result.rows[0] });
    } catch (error) {
      console.error("WITHDRAW DTR CERTIFICATION ERROR:", error);
      return res.status(500).json({ message: "Failed to withdraw the certification." });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | FINAL EVALUATION
  |--------------------------------------------------------------------------
  |
  | At the end of the OJT the supervisor rates the student once, on every
  | criterion of the form the coordinator keeps, and writes remarks. The
  | form in use is the active row of evaluation_forms; saving a changed
  | form adds a row, so an evaluation already submitted keeps the criteria
  | it was written on (its form_snapshot). See migration 031.
  |
  | The form the system starts with is a sample, and is marked as one.
  |
  */

  // Since November 2026 (migration 074) a criterion may carry a weight and a
  // sentence for each rating, as PSU's FM-AA-INT-13 does; a weighted form
  // gives an OJT grade (services/evaluationGrade.ts).
  type FormCriterion = GradedCriterion;

  const FORM_COLUMNS = `f.id, f.name, f.scale_max, f.criteria, f.is_sample, f.created_at`;
  const FINAL_COLUMNS = `
    e.id, e.student_id, e.form_snapshot, e.supervisor_name, e.ratings,
    e.average::float AS average, e.grade::float AS grade, e.outcome, e.remarks, e.submitted_at, e.updated_at
  `;

  /** Why this supervisor may not sign, in words for them, or null (Plan B Task 9: services/profileCompleteness.ts). */
  async function signingRefusalFor(supervisorId: string, signing: "dtr" | "fm13", what: string): Promise<string | null> {
    const row = await pool.query<SupervisorFacts>(`SELECT ${FACT_COLUMNS} FROM supervisors WHERE supervisor_id = $1`, [supervisorId]);
    if (row.rows.length === 0) return "Your account was not found.";
    const blockers = signingBlockers(row.rows[0], signing);
    return blockers.length === 0 ? null : signingRefusal(blockers, what);
  }

  const activeForm = () =>
    pool
      .query<{ id: number; name: string; scale_max: number; criteria: FormCriterion[]; is_sample: boolean }>(
        `SELECT ${FORM_COLUMNS} FROM evaluation_forms f WHERE f.is_active = TRUE ORDER BY f.id DESC LIMIT 1`
      )
      .then((result) => result.rows[0] ?? null);

  app.get(
    "/api/evaluation-form",
    requireRole(["student", "supervisor", "coordinator"]),
    async (_req, res) => {
      try {
        // can_edit: whether this account may revise the shared form (staff covering every campus; an
        // office coordinator while no system-scope account is active: auth/scope.ts sharedRecordsScope).
        return res.json({ form: await activeForm(), can_edit: seesEveryone(await sharedRecordsScope(pool, currentScope())) });
      } catch (error) {
        console.error("GET EVALUATION FORM ERROR:", error);
        return res.status(500).json({ message: "Failed to load the evaluation form." });
      }
    }
  );

  // The one FM-13 form is shared by every campus, so only staff whose scope covers every campus
  // (the Director, or a system grant) may revise it: a campus coordinator is refused before the body is read.
  // While no system-scope account is active, the office coordinator may (sharedRecordsScope; final review I2).
  app.put("/api/coordinator/evaluation-form", requireStaff, async (req, res) => {
    try {
      if (!seesEveryone(await sharedRecordsScope(pool, currentScope()))) {
        return res.status(403).json({
          code: "FORM_IS_SHARED",
          message: "The final evaluation form is shared by every campus. Ask the OJT Director to change it.",
        });
      }
      const input = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
      const name = text(input.name);
      const scale = Number(input.scale_max);
      if (name.length < 3 || name.length > 100) {
        return res.status(400).json({ message: "Give the form a name (3 to 100 characters)." });
      }
      if (!Number.isInteger(scale) || scale < 3 || scale > 10) {
        return res.status(400).json({ message: "The top of the rating scale must be a whole number from 3 to 10." });
      }
      if (!Array.isArray(input.criteria) || input.criteria.length < 2 || input.criteria.length > 20) {
        return res.status(400).json({ message: "A form needs 2 to 20 criteria." });
      }
      const criteria: FormCriterion[] = [];
      for (const [index, raw] of input.criteria.entries()) {
        const item = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const label = text(item.label);
        const description = text(item.description);
        if (label.length < 3 || label.length > 80) {
          return res.status(400).json({ message: `Criterion ${index + 1} needs a name (3 to 80 characters).` });
        }
        if (description.length > 300) {
          return res.status(400).json({ message: `Keep the description of "${label}" to 300 characters.` });
        }
        if (criteria.some((other) => other.label.toLowerCase() === label.toLowerCase())) {
          return res.status(400).json({ message: `"${label}" is on the form twice.` });
        }
        const grading = readGrading(item, label, scale);
        if ("problem" in grading) return res.status(400).json({ message: grading.problem });
        criteria.push({ key: `c${index + 1}`, label, description, ...grading });
      }
      // Weights are all or nothing, and add up to 100.
      const weighted = criteria.filter((criterion) => criterion.weight !== undefined).length;
      if (weighted > 0 && (weighted < criteria.length || !isWeighted(criteria))) {
        return res.status(400).json({ message: "Give every criterion a weight, adding up to 100%, or give none." });
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`UPDATE evaluation_forms SET is_active = FALSE WHERE is_active = TRUE`);
        const saved = await client.query(
          `INSERT INTO evaluation_forms AS f (name, scale_max, criteria, is_active, is_sample, created_by)
           VALUES ($1, $2, $3::jsonb, TRUE, FALSE, $4)
           RETURNING ${FORM_COLUMNS}`,
          [name, scale, JSON.stringify(criteria), (req as AuthedRequest).auth!.id]
        );
        await client.query("COMMIT");
        return res.json({ message: "Evaluation form saved.", form: saved.rows[0] });
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      console.error("SAVE EVALUATION FORM ERROR:", error);
      return res.status(500).json({ message: "Failed to save the evaluation form." });
    }
  });

  // Which of the supervisor's own interns already have a final evaluation,
  // in one answer, so the Review queue does not ask once per intern.
  // scope: own interns only: sqlSameId(s.supervisor_id, $1), bound to the signed-in supervisor's id (homes.test.cjs).
  app.get("/api/supervisor/final-evaluations", requireRole("supervisor"), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      const result = await pool.query<{ student_id: string }>(
        `SELECT TRIM(e.student_id::text) AS student_id
         FROM final_evaluations e
         JOIN students s ON ${sqlSameId("s.student_id", "e.student_id")}
         WHERE ${sqlSameId("s.supervisor_id", "$1")}
         ORDER BY 1`,
        [auth.id]
      );
      return res.json({ student_ids: result.rows.map((row) => row.student_id) });
    } catch (error) {
      console.error("LIST FINAL EVALUATIONS ERROR:", error);
      return res.status(500).json({ message: "Failed to load the final evaluations." });
    }
  });

  app.get(
    "/api/final-evaluations/:studentId",
    requireRole(["student", "supervisor", "coordinator"]),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth!;
        const id = String(req.params.studentId);
        if (auth.role === "student" && !sameId(auth.id, id)) {
          return res.status(403).json({ message: "You can only see your own evaluation." });
        }
        if (auth.role === "supervisor") {
          const assigned = await pool.query(
            `SELECT 1 FROM students WHERE student_id = $1 AND supervisor_id = $2`,
            [id, auth.id]
          );
          if (assigned.rows.length === 0) {
            return res.status(403).json({ message: "You can only view your own interns." });
          }
        }
        const result = await pool.query(
          `SELECT ${FINAL_COLUMNS} FROM final_evaluations e WHERE e.student_id = $1`,
          [id]
        );
        return res.json({ evaluation: result.rows[0] ?? null });
      } catch (error) {
        console.error("GET FINAL EVALUATION ERROR:", error);
        return res.status(500).json({ message: "Failed to load the final evaluation." });
      }
    }
  );

  // Submits the final evaluation, or changes the one already submitted.
  app.put("/api/final-evaluations/:studentId", requireRole("supervisor"), async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      const id = String(req.params.studentId);
      const owner = await pool.query<{ name: string; supervisor_name: string }>(
        `SELECT s.name, sup.name AS supervisor_name
         FROM students s JOIN supervisors sup ON sup.supervisor_id = s.supervisor_id
         WHERE s.student_id = $1 AND s.supervisor_id = $2`,
        [id, auth.id]
      );
      if (owner.rows.length === 0) {
        return res.status(403).json({ message: "You can only evaluate your own interns." });
      }
      const refusal = await signingRefusalFor(auth.id, "fm13", "sign the final evaluation");
      if (refusal) return res.status(403).json({ code: "SIGNING_BLOCKED", message: refusal });
      const form = await activeForm();
      if (!form) {
        return res.status(409).json({ message: "The OJT coordinator has not set up the evaluation form yet." });
      }
      // The form the supervisor filled in must be the one in use now.
      if (Number(req.body?.form_id) !== form.id) {
        return res.status(409).json({
          message: "The evaluation form has changed. Reload the page and fill in the current one.",
        });
      }
      const given = req.body?.ratings && typeof req.body.ratings === "object" ? (req.body.ratings as Record<string, unknown>) : {};
      const ratings: Record<string, number> = {};
      for (const criterion of form.criteria) {
        const value = given[criterion.key];
        if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > form.scale_max) {
          return res.status(400).json({
            message: `Rate "${criterion.label}" from 1 to ${form.scale_max}.`,
          });
        }
        ratings[criterion.key] = value;
      }
      const remarks = text(req.body?.remarks);
      if (remarks.length < 10 || remarks.length > 2000) {
        return res.status(400).json({ message: "Write your overall remarks (10 to 2000 characters)." });
      }
      const outcome = readOutcome(req.body?.outcome);
      if ("problem" in outcome) return res.status(400).json({ message: outcome.problem });
      const values = Object.values(ratings);
      const average = Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 100) / 100;
      const graded = ojtGrade(form.criteria, ratings, form.scale_max);
      const snapshot = { name: form.name, scale_max: form.scale_max, criteria: form.criteria };

      const result = await pool.query(
        `
        INSERT INTO final_evaluations AS e
          (student_id, form_id, form_snapshot, supervisor_id, supervisor_name, ratings, average, remarks, grade, outcome)
        VALUES ($1, $2, $3::jsonb, $4, $5, $6::jsonb, $7, $8, $9, $10::jsonb)
        ON CONFLICT (student_id) DO UPDATE
          SET form_id = EXCLUDED.form_id,
              form_snapshot = EXCLUDED.form_snapshot,
              supervisor_id = EXCLUDED.supervisor_id,
              supervisor_name = EXCLUDED.supervisor_name,
              ratings = EXCLUDED.ratings,
              average = EXCLUDED.average,
              remarks = EXCLUDED.remarks,
              grade = EXCLUDED.grade,
              outcome = EXCLUDED.outcome,
              updated_at = NOW()
        RETURNING ${FINAL_COLUMNS}, (e.submitted_at = e.updated_at) AS is_new
        `,
        [
          id, form.id, JSON.stringify(snapshot), auth.id, owner.rows[0].supervisor_name, JSON.stringify(ratings), average, remarks,
          graded?.grade ?? null, JSON.stringify(outcome),
        ]
      );
      const { is_new: isNew, ...evaluation } = result.rows[0];
      const score = graded ? `an OJT grade of ${graded.grade.toFixed(2)}` : `${average} out of ${form.scale_max} on average`;

      await quietly("FINAL EVALUATION NOTIFICATION ERROR", async () => {
        await createNotification({
          studentId: id,
          // The Resolution Center's Internship evaluation (November 2026).
          link: "/student/resolution?tab=evaluation",
          title: isNew ? "Final evaluation submitted" : "Final evaluation updated",
          message: `${owner.rows[0].supervisor_name} ${isNew ? "submitted" : "updated"} your final evaluation: ${score}.`,
          type: "evaluation",
        });
        if (isNew) {
          await notifyCoordinators({ studentId: id }, {
            entity: { type: "student", id },
            link: `/coordinator/students/${encodeURIComponent(id)}`,
            title: "Final evaluation submitted",
            message: `${owner.rows[0].supervisor_name} submitted the final evaluation of ${owner.rows[0].name}: ${score}.`,
            type: "info",
          });
        }
      });

      return res.status(isNew ? 201 : 200).json({
        message: isNew ? "Final evaluation submitted." : "Final evaluation updated.",
        evaluation,
      });
    } catch (error) {
      console.error("SAVE FINAL EVALUATION ERROR:", error);
      return res.status(500).json({ message: "Failed to save the final evaluation." });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | NOTIFICATION PREFERENCES (everyone, for themselves)
  |--------------------------------------------------------------------------
  |
  | See services/notificationPreferences.ts. In-app notifications are not
  | affected by anything here.
  |
  */

  app.get(
    "/api/notification-preferences",
    requireRole(["student", "supervisor", "coordinator"]),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth!;
        const stored = await pool.query<{ category: string; push: boolean; email: boolean }>(
          `SELECT category, push, email FROM notification_preferences WHERE role = $1 AND account_id = $2`,
          [auth.role, auth.id]
        );
        const chosen = new Map(stored.rows.map((row) => [row.category, row]));
        return res.json({
          categories: categoriesFor(auth.role).map((category) => ({
            ...category,
            push: category.has_push ? (chosen.get(category.key)?.push ?? true) : false,
            email: category.has_email ? (chosen.get(category.key)?.email ?? true) : false,
          })),
        });
      } catch (error) {
        console.error("GET NOTIFICATION PREFERENCES ERROR:", error);
        return res.status(500).json({ message: "Failed to load your notification choices." });
      }
    }
  );

  app.put(
    "/api/notification-preferences",
    requireRole(["student", "supervisor", "coordinator"]),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth!;
        const category = categoriesFor(auth.role).find((item) => item.key === req.body?.category);
        if (!category) {
          return res.status(400).json({ message: "Choose one of the listed kinds of notification." });
        }
        const { push, email } = (req.body ?? {}) as { push?: unknown; email?: unknown };
        if ((push !== undefined && typeof push !== "boolean") || (email !== undefined && typeof email !== "boolean")) {
          return res.status(400).json({ message: "Each choice is on or off." });
        }
        if (push === undefined && email === undefined) {
          return res.status(400).json({ message: "Say what to change." });
        }
        if ((push !== undefined && !category.has_push) || (email !== undefined && !category.has_email)) {
          return res.status(400).json({ message: "That kind of notification is not sent that way." });
        }
        // What is not sent is left as it was.
        const result = await pool.query<{ push: boolean; email: boolean }>(
          `INSERT INTO notification_preferences AS p (role, account_id, category, push, email)
           VALUES ($1, $2, $3, COALESCE($4, TRUE), COALESCE($5, TRUE))
           ON CONFLICT (role, account_id, category) DO UPDATE
             SET push = COALESCE($4, p.push), email = COALESCE($5, p.email), updated_at = NOW()
           RETURNING push, email`,
          [auth.role, auth.id, category.key, push ?? null, email ?? null]
        );
        return res.json({
          message: "Saved.",
          category: {
            ...category,
            push: category.has_push ? result.rows[0].push : false,
            email: category.has_email ? result.rows[0].email : false,
          },
        });
      } catch (error) {
        console.error("SAVE NOTIFICATION PREFERENCE ERROR:", error);
        return res.status(500).json({ message: "Failed to save your choice." });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | COORDINATOR ACCOUNTS
  |--------------------------------------------------------------------------
  |
  | A coordinator can list the coordinator accounts, add one, deactivate or
  | reactivate one, and give one a temporary password (the reset route
  | above). A new account, like every account a coordinator creates, must
  | set its own password at first sign-in.
  |
  | Two things are refused so the programme can never be locked out of its
  | own system: deactivating yourself, and deactivating the last active
  | coordinator. An account is never deleted.
  |
  */

  const COORDINATOR_COLUMNS = `c.coordinator_id, c.name, c.email, c.department, c.is_active, c.created_at`;

  app.get("/api/coordinator/coordinators", requireCoordinator, async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      const result = await pool.query(
        `SELECT ${COORDINATOR_COLUMNS}, (c.coordinator_id = $1) AS is_self
         FROM coordinators c ORDER BY c.is_active DESC, c.name, c.coordinator_id`,
        [auth.id]
      );
      return res.json({ coordinators: result.rows });
    } catch (error) {
      console.error("GET COORDINATORS ERROR:", error);
      return res.status(500).json({ message: "Failed to load the coordinator accounts." });
    }
  });

  app.post("/api/coordinator/coordinators", requireOffice, async (req, res) => {
    try {
      const name = text(req.body?.name);
      const email = text(req.body?.email).toLowerCase();
      const department = text(req.body?.department);
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      // The ID is the system's: the year, the campus and its next coordinator
      // number, such as 26-LN-601 (services/staffIds.ts). One typed in is refused.
      if (req.body?.coordinator_id !== undefined) {
        return res.status(400).json({ message: "The account ID is given by the system. Choose the campus instead." });
      }
      const campus = campusOf(req.body?.campus);
      if (!campus) {
        return res.status(400).json({ message: "Choose the coordinator's campus." });
      }
      if (name.length < 2 || name.length > 150) {
        return res.status(400).json({ message: "Enter the coordinator's name." });
      }
      if (!EMAIL_PATTERN.test(email) || email.length > 150) {
        return res.status(400).json({ message: "Enter a valid email address." });
      }
      if (department.length > 150) {
        return res.status(400).json({ message: "Keep the department to 150 characters." });
      }
      const policyError = passwordPolicyError(password);
      if (policyError) {
        return res.status(400).json({ message: `Starting password: ${policyError}` });
      }
      // Plan B Task 2: only a grant the maker holds can be passed on. The
      // Director may give any onboarded campus; a coordinator only a campus
      // they hold whole (or a system grant). A campus not yet onboarded
      // (campuses.is_active) is given to nobody: the account is made, with
      // its campus's ID, and sees no student until the campus is onboarded
      // and someone grants it.
      const campusRow = await pool.query<{ id: number; is_active: boolean }>(`SELECT id, is_active FROM campuses WHERE code = $1`, [campus.code]);
      if (campusRow.rows.length === 0) {
        return res.status(400).json({ message: "Choose the coordinator's campus." });
      }
      const auth = (req as AuthedRequest).auth!;
      const grantCampus = campusRow.rows[0].is_active ? Number(campusRow.rows[0].id) : null;
      if (grantCampus !== null && (auth.role as string) !== "director") {
        const scope = currentScope();
        const holds = scope.kind === "grants" && (scope.system || scope.campuses.includes(grantCampus));
        if (!holds) {
          return res.status(403).json({ message: "You can only make a coordinator for a campus you look after whole." });
        }
      }
      const taken = await pool.query(`SELECT 1 FROM coordinators WHERE LOWER(email) = $1`, [email]);
      if (taken.rows.length > 0) {
        return res.status(409).json({ message: "A coordinator with that email already exists." });
      }
      const hashed = await hashPassword(password);
      const client = await pool.connect();
      let made;
      try {
        await client.query("BEGIN");
        // Two made at once would read the same next number: one waits for the other.
        await lockStaffIds(client, "coordinator");
        const id = await nextStaffId(client, "coordinator", campus);
        made = await client.query(
          `INSERT INTO coordinators AS c
             (coordinator_id, email, password, name, department, is_active, must_change_password)
           VALUES ($1, $2, $3, $4, $5, TRUE, TRUE)
           RETURNING ${COORDINATOR_COLUMNS}`,
          [id, email, hashed, name, department || null]
        );
        // Plan B Task 2: the new coordinator looks after the campus they are
        // made on, granted by whoever made them (auth/grants.ts), when that
        // campus is onboarded. No trigger grants it, and no campus is assumed.
        if (grantCampus !== null) {
          await grantRole(
            client,
            { kind: "faculty", id },
            "coordinator",
            { scopeKind: "campus", scopeId: grantCampus },
            { role: auth.role as GrantActor["role"], id: auth.id },
            "A coordinator of the campus they were made on"
          );
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      return res.status(201).json({
        message: `Coordinator account ${made.rows[0].coordinator_id} created. They must set their own password at first sign-in.`,
        coordinator: made.rows[0],
      });
    } catch (error) {
      if (error instanceof StaffIdError) {
        return res.status(409).json({ message: error.message });
      }
      if ((error as { code?: string }).code === "23505") {
        return res.status(409).json({ message: "A coordinator with that email already exists." });
      }
      console.error("CREATE COORDINATOR ERROR:", error);
      return res.status(500).json({ message: "Failed to create the coordinator account." });
    }
  });

  app.patch("/api/coordinator/coordinators/:id/status", requireOffice, async (req, res) => {
    const client = await pool.connect();
    try {
      const auth = (req as AuthedRequest).auth!;
      const target = String(req.params.id);
      if (typeof req.body?.is_active !== "boolean") {
        return res.status(400).json({ message: "Say whether the account is active." });
      }
      const active: boolean = req.body.is_active;
      // Only a coordinator can be deactivating their own account here (a Director's id is not a coordinator's).
      if (!active && auth.role === "coordinator" && sameId(target, auth.id)) {
        return res.status(409).json({
          message: "You cannot deactivate your own account. Ask another coordinator to do it.",
        });
      }

      await client.query("BEGIN");
      // Every active row is locked, so two coordinators deactivating each
      // other at the same moment cannot leave nobody.
      // Only coordinators count: an instructor is a coordinators row too, but holds no coordinator grant.
      const actives = await client.query<{ coordinator_id: string }>(
        `SELECT c.coordinator_id FROM coordinators c WHERE c.is_active = TRUE AND ${liveCoordinatorSql("c.coordinator_id")} FOR UPDATE OF c`
      );
      if (!active && actives.rows.length === 1 && sameId(actives.rows[0].coordinator_id, target)) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          message: "This is the only active coordinator account. Add or reactivate another before deactivating it.",
        });
      }
      // Deactivating also ends the account's sessions.
      const result = await client.query(
        `UPDATE coordinators c
         SET is_active = $2,
             auth_version = CASE WHEN $2 THEN c.auth_version ELSE c.auth_version + 1 END
         WHERE c.coordinator_id = $1
         RETURNING ${COORDINATOR_COLUMNS}`,
        [target, active]
      );
      if (result.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ message: "Coordinator account not found." });
      }
      await client.query("COMMIT");
      if (!active) closeNotificationStreams({ role: "coordinator", id: target });
      return res.json({
        message: active ? "Coordinator account reactivated." : "Coordinator account deactivated.",
        coordinator: result.rows[0],
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      console.error("COORDINATOR STATUS ERROR:", error);
      return res.status(500).json({ message: "Failed to update the coordinator account." });
    } finally {
      client.release();
    }
  });

  /*
  |--------------------------------------------------------------------------
  | SITE VISITS (coordinator)
  |--------------------------------------------------------------------------
  |
  | A log of the coordinator's visits to host companies: when, what was
  | found, and what needs following up. Any coordinator can read and add
  | visits; a visit can be corrected or removed afterwards.
  |
  */

  function readVisit(
    body: unknown
  ): { visit: { companyId: number; date: string; findings: string; followUp: string | null } } | { problem: string } {
    const input = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const companyId = Number(input.company_id);
    const date = text(input.visit_date);
    const findings = text(input.findings);
    const followUp = text(input.follow_up);
    if (!Number.isInteger(companyId) || companyId <= 0) {
      return { problem: "Choose the company that was visited." };
    }
    if (!DATE_PATTERN.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
      return { problem: "Give the date of the visit, written as YYYY-MM-DD." };
    }
    if (date > phToday()) {
      return { problem: "A visit is logged after it happens; that date has not come yet." };
    }
    if (findings.length < 10 || findings.length > 3000) {
      return { problem: "Say what you found on the visit (10 to 3000 characters)." };
    }
    if (followUp.length > 1000) {
      return { problem: "Keep the follow-up to 1000 characters." };
    }
    return { visit: { companyId, date, findings, followUp: followUp || null } };
  }

  const VISIT_COLUMNS = `
    v.id, v.company_id, c.name AS company, TO_CHAR(v.visit_date, 'YYYY-MM-DD') AS visit_date,
    v.visited_by_name, v.findings, v.follow_up, v.created_at
  `;
  const VISIT_FROM = `site_visits v JOIN companies c ON c.id = v.company_id`;

  app.get("/api/coordinator/site-visits", requireCoordinator, async (req, res) => {
    try {
      const company = req.query.company_id;
      if (company !== undefined && !/^\d{1,9}$/.test(String(company))) {
        return res.status(400).json({ message: "That is not a company." });
      }
      // Phase 2.3: a visit about one student (a check-in marked done) is shown
      // only within the coordinator's scope; Task 4: one about a whole company,
      // only when the company is inside it.
      const scope = scopeCondition("v.student_id", 1);
      const companies = companyScopeSql(currentScope(), "c", 1 + scope.values.length);
      const result = await pool.query(
        `SELECT ${VISIT_COLUMNS} FROM ${VISIT_FROM}
         WHERE ($1::int IS NULL OR v.company_id = $1::int) AND v.status = 'done'
           AND (v.student_id IS NULL OR (TRUE${scope.sql}))
           AND (v.student_id IS NOT NULL OR ${companies.sql})
         ORDER BY v.visit_date DESC, v.id DESC LIMIT 500`,
        [company === undefined ? null : Number(company), ...scope.values, ...companies.values]
      );
      return res.json({ visits: result.rows });
    } catch (error) {
      console.error("GET SITE VISITS ERROR:", error);
      return res.status(500).json({ message: "Failed to load the site visits." });
    }
  });

  app.post("/api/coordinator/site-visits", requireCoordinator, async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      const read = readVisit(req.body);
      if ("problem" in read) return res.status(400).json({ message: read.problem });
      // Task 4: a company outside the scope is refused as one that does not exist.
      const inScope = companyScopeSql(currentScope(), "c", 1);
      const [company, me] = await Promise.all([
        pool.query(`SELECT 1 FROM companies c WHERE c.id = $1 AND ${inScope.sql}`, [read.visit.companyId, ...inScope.values]),
        pool.query<{ name: string }>(`SELECT name FROM coordinators WHERE coordinator_id = $1`, [auth.id]),
      ]);
      if (company.rows.length === 0) {
        return res.status(400).json({ message: "Choose a company from the Companies page." });
      }
      const saved = await pool.query<{ id: number }>(
        `INSERT INTO site_visits (company_id, visit_date, visited_by, visited_by_name, findings, follow_up)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [read.visit.companyId, read.visit.date, auth.id, me.rows[0]?.name || "OJT coordinator", read.visit.findings, read.visit.followUp]
      );
      const result = await pool.query(`SELECT ${VISIT_COLUMNS} FROM ${VISIT_FROM} WHERE v.id = $1`, [saved.rows[0].id]);
      return res.status(201).json({ message: "Visit logged.", visit: result.rows[0] });
    } catch (error) {
      console.error("CREATE SITE VISIT ERROR:", error);
      return res.status(500).json({ message: "Failed to log the visit." });
    }
  });

  app.put("/api/coordinator/site-visits/:id", requireCoordinator, async (req, res) => {
    try {
      if (!/^\d{1,9}$/.test(String(req.params.id))) {
        return res.status(404).json({ message: "Visit not found." });
      }
      const read = readVisit(req.body);
      if ("problem" in read) return res.status(400).json({ message: read.problem });
      // Task 4: moved to a company outside the scope: refused as one that does not exist.
      const inScope = companyScopeSql(currentScope(), "c", 1);
      const company = await pool.query(`SELECT 1 FROM companies c WHERE c.id = $1 AND ${inScope.sql}`, [read.visit.companyId, ...inScope.values]);
      if (company.rows.length === 0) {
        return res.status(400).json({ message: "Choose a company from the Companies page." });
      }
      const updated = await pool.query(
        `UPDATE site_visits SET company_id = $2, visit_date = $3, findings = $4, follow_up = $5, updated_at = NOW()
         WHERE id = $1 AND status = 'done' RETURNING id`,
        [Number(req.params.id), read.visit.companyId, read.visit.date, read.visit.findings, read.visit.followUp]
      );
      if (updated.rows.length === 0) return res.status(404).json({ message: "Visit not found." });
      const result = await pool.query(`SELECT ${VISIT_COLUMNS} FROM ${VISIT_FROM} WHERE v.id = $1`, [Number(req.params.id)]);
      return res.json({ message: "Visit updated.", visit: result.rows[0] });
    } catch (error) {
      console.error("UPDATE SITE VISIT ERROR:", error);
      return res.status(500).json({ message: "Failed to update the visit." });
    }
  });

  app.delete("/api/coordinator/site-visits/:id", requireCoordinator, async (req, res) => {
    try {
      if (!/^\d{1,9}$/.test(String(req.params.id))) {
        return res.status(404).json({ message: "Visit not found." });
      }
      const auth = (req as AuthedRequest).auth!;
      const result = await pool.query<{ company_id: number; visit_date: string }>(
        deleteKeeping({
          table: "site_visits",
          alias: "v",
          where: `WHERE v.id = $1`,
          select: `v.company_id, TO_CHAR(v.visit_date, 'YYYY-MM-DD') AS visit_date`,
          actor: ["$2", "$3"],
        }),
        [Number(req.params.id), auth.role, auth.id]
      );
      if (result.rows.length === 0) return res.status(404).json({ message: "Visit not found." });
      return res.json({ message: "Visit removed.", visit: result.rows[0] });
    } catch (error) {
      console.error("DELETE SITE VISIT ERROR:", error);
      return res.status(500).json({ message: "Failed to remove the visit." });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | PROJECTIONS AND ALERTS
  |--------------------------------------------------------------------------
  |
  | See services/insights.ts for how each is worked out. A student sees
  | their own projection, a supervisor their interns', the coordinator
  | every active student's (optionally one term's). Alerts are the
  | coordinator's.
  |
  */

  app.get(
    "/api/projections",
    requireRole(["student", "supervisor", "coordinator"]),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth!;
        // The coordinator may narrow it (term, college, program, block,
        // company, supervisor). A student or supervisor always gets their own.
        let filters: StudentFilters = {};
        if (auth.role === "coordinator") {
          const read = readStudentFilters(req.query as Record<string, unknown>);
          if ("problem" in read) return res.status(400).json({ message: read.problem });
          filters = read.filters;
        }
        // The kept value (services/projection.ts), worked out first where it is missing or old.
        const projections = await keptProjectionsFor(pool, {
          studentId: auth.role === "student" ? auth.id : undefined,
          supervisorId: auth.role === "supervisor" ? auth.id : undefined,
          filters,
        });
        return res.json({ projections });
      } catch (error) {
        console.error("GET PROJECTIONS ERROR:", error);
        return res.status(500).json({ message: "Failed to work out the projections." });
      }
    }
  );

  app.get("/api/coordinator/alerts", requireCoordinator, async (_req, res) => {
    try {
      // Phase 1.6: no filters but the coordinator's scope, if they have one.
      const read = readStudentFilters({});
      // A problem cannot come from no filters; if it ever did, nothing is shown (fail closed).
      return res.json({ alerts: await coordinatorAlerts(pool, new Date(), "filters" in read ? read.filters : { scope: { kind: "none" } }) });
    } catch (error) {
      console.error("GET ALERTS ERROR:", error);
      return res.status(500).json({ message: "Failed to load the alerts." });
    }
  });

  // The figures behind the exports: students with their projection, and
  // the same students summed by company, by program and by block. Takes
  // the coordinator's filters.
  app.get("/api/coordinator/report", requireCoordinator, async (req, res) => {
    try {
      const read = readStudentFilters(req.query as Record<string, unknown>);
      if ("problem" in read) return res.status(400).json({ message: read.problem });
      return res.json(await programmeReport(pool, read.filters));
    } catch (error) {
      console.error("GET REPORT ERROR:", error);
      return res.status(500).json({ message: "Failed to build the report." });
    }
  });
}
