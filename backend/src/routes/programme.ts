import { once } from "node:events";
import nodePath from "node:path";
import type express from "express";
import { Zip, ZipPassThrough } from "fflate";
import type { Pool } from "pg";
import { currentScope, traineeInScope, traineeScopeSql } from "../auth/scope";
import { phClock } from "../services/phTime";
import { pictureZipNames, zipNames, zipProblem } from "../services/documentZip";
import { readPrivateFile } from "../services/privateFileStore";
import { programmeReport, studentPerformance } from "../services/insights";
import { keptProjectionsFor, projectionsChanged, storedProjection } from "../services/projection";
import {
  BEHIND_AFTER_SCHEDULED_DAYS,
  BEHIND_ATTENDANCE_PERCENT,
  BEHIND_LATE_TASKS,
  LATE_AFTER_MINUTES,
  PERFORMANCE_RULES,
} from "../services/performance";
import { bindFilters, filterConditions, readStudentFilters } from "../services/studentScope";
import { BLOCK_NAME_SQL } from "../services/academics";
import { compareSchedule, patternKey, readPattern, scheduleKey, type PatternDay, type ReadPattern } from "../services/schedules";
import { termSetup } from "../services/termSetup";
import { sameId } from "../services/ids";
import { restrictedDocument } from "../services/deliverables";

/*
|--------------------------------------------------------------------------
| THE PROGRAMME, FOR THE COORDINATOR (Round 2, Phase 5)
|--------------------------------------------------------------------------
|
|   performance   each student's figures, status word and sentence
|   documents zip the filtered documents as one download
|   kpi targets   the six key figures' targets, changed from the dashboard
|   filter views  a coordinator's saved choices of the filter bar
|   term setup    what a term still needs, counted
|   block schedule  one weekly schedule for every student of a block
|
| Every route here is the coordinator's.
|
*/

type Role = "student" | "supervisor" | "coordinator";
export type Authed = express.Request & { auth?: { role: Role; id: string } };

export type ProgrammeDependencies = {
  pool: Pool;
  requireRole: (roles: Role | Role[]) => express.RequestHandler;
  requireCoordinator: express.RequestHandler;
  createNotification: (notification: {
    studentId?: string | null;
    supervisorId?: string | null;
    title: string;
    message: string;
    type?: string;
    link?: string;
  }) => Promise<void>;
};

export function registerProgrammeRoutes(app: express.Express, deps: ProgrammeDependencies): void {
  const { pool, requireCoordinator } = deps;

  /*
  | Student performance
  */

  // What the status words mean, sent with the figures so the page explains
  // them from the same place they are decided.
  const explained = {
    rules: PERFORMANCE_RULES,
    thresholds: {
      late_after_minutes: LATE_AFTER_MINUTES,
      behind_attendance_percent: BEHIND_ATTENDANCE_PERCENT,
      behind_after_scheduled_days: BEHIND_AFTER_SCHEDULED_DAYS,
      behind_late_tasks: BEHIND_LATE_TASKS,
    },
  };

  app.get("/api/coordinator/performance", requireCoordinator, async (req, res) => {
    try {
      const read = readStudentFilters(req.query as Record<string, unknown>);
      if ("problem" in read) return res.status(400).json({ message: read.problem });
      const report = await programmeReport(pool, read.filters, new Date(), { performance: true });
      // Each finish date as kept (Iteration 11), the same one every view shows.
      const kept = new Map((await keptProjectionsFor(pool, { filters: read.filters })).map((row) => [row.student_id, row]));
      const students = report.students.map((row: { student_id: string }) => {
        const own = kept.get(row.student_id);
        return own
          ? { ...row, projected_finish: own.projected_finish, remaining_hours: own.remaining_hours, at_risk: own.at_risk, risk_reason: own.risk_reason }
          : row;
      });
      return res.json({ students, ...explained });
    } catch (error) {
      console.error("GET PERFORMANCE ERROR:", error);
      return res.status(500).json({ message: "Failed to work out the students' performance." });
    }
  });

  // One student's, for the top of their record. Null for a student who is
  // not active: there is nothing current to say about them.
  app.get("/api/coordinator/students/:studentId/performance", requireCoordinator, async (req, res) => {
    try {
      // Outside the coordinator's scope reads exactly as a student who does not
      // exist (auth/scope.ts ROUTES_SCOPED_IN_HANDLER): null.
      const visible = await traineeInScope(pool, currentScope(), String(req.params.studentId));
      const found = visible ? await studentPerformance(pool, String(req.params.studentId)) : null;
      // The finish date as kept (Iteration 11): the one the student and their supervisor see.
      const kept = found ? await storedProjection(pool, String(req.params.studentId)) : null;
      const student = found && kept
        ? { ...found, projected_finish: kept.projected_end_date, remaining_hours: kept.remaining_hours, at_risk: kept.at_risk, risk_reason: kept.risk_reason ?? "" }
        : found;
      return res.json({ student, ...explained });
    } catch (error) {
      console.error("GET STUDENT PERFORMANCE ERROR:", error);
      return res.status(500).json({ message: "Failed to work out this student's performance." });
    }
  });

  /*
  | Saved views of the filter bar, each coordinator's own
  */

  const FILTER_KEYS = ["term", "college", "program", "block", "company", "supervisor"] as const;

  app.get("/api/coordinator/filter-views", requireCoordinator, async (req, res) => {
    try {
      const views = await pool.query(
        `SELECT id, name, filters FROM filter_views WHERE coordinator_id = $1 ORDER BY LOWER(name)`,
        [(req as Authed).auth!.id]
      );
      return res.json({ views: views.rows });
    } catch (error) {
      console.error("GET FILTER VIEWS ERROR:", error);
      return res.status(500).json({ message: "Failed to load your saved views." });
    }
  });

  app.post("/api/coordinator/filter-views", requireCoordinator, async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      if (!name || name.length > 60) return res.status(400).json({ message: "Give the view a name of 60 characters or fewer." });
      const sent: unknown = req.body?.filters;
      if (!sent || typeof sent !== "object" || Array.isArray(sent)) {
        return res.status(400).json({ message: "Choose at least one filter before saving a view." });
      }
      // Only the bar's six choices are kept, and only as the bar itself would send them.
      const asQuery: Record<string, unknown> = {};
      for (const key of FILTER_KEYS) {
        const value = (sent as Record<string, unknown>)[key];
        if (typeof value === "string" && value.trim()) asQuery[key] = value.trim();
      }
      const read = readStudentFilters(asQuery);
      if ("problem" in read) return res.status(400).json({ message: read.problem });
      const filters = Object.fromEntries(Object.entries(read.filters).filter(([key]) => key !== "scope").map(([key, value]) => [key, String(value)]));
      if (Object.keys(filters).length === 0) {
        return res.status(400).json({ message: "Choose at least one filter before saving a view." });
      }
      const owned = await pool.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM filter_views WHERE coordinator_id = $1`, [auth.id]);
      if (owned.rows[0].n >= MAX_VIEWS) {
        return res.status(409).json({ message: `You can keep ${MAX_VIEWS} saved views. Remove one first.` });
      }
      const saved = await pool.query(
        `INSERT INTO filter_views (coordinator_id, name, filters) VALUES ($1, $2, $3::jsonb) RETURNING id, name, filters`,
        [auth.id, name, JSON.stringify(filters)]
      );
      return res.status(201).json({ message: `View "${name}" saved.`, view: saved.rows[0] });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") {
        return res.status(409).json({ message: "You already have a view with that name." });
      }
      console.error("SAVE FILTER VIEW ERROR:", error);
      return res.status(500).json({ message: "Failed to save the view." });
    }
  });

  app.delete("/api/coordinator/filter-views/:id", requireCoordinator, async (req, res) => {
    try {
      if (!/^[0-9]{1,9}$/.test(String(req.params.id))) return res.status(404).json({ message: "View not found." });
      const gone = await pool.query<{ name: string }>(
        `DELETE FROM filter_views WHERE id = $1 AND coordinator_id = $2 RETURNING name`,
        [req.params.id, (req as Authed).auth!.id]
      );
      if (gone.rows.length === 0) return res.status(404).json({ message: "View not found." });
      return res.json({ message: `View "${gone.rows[0].name}" removed.` });
    } catch (error) {
      console.error("REMOVE FILTER VIEW ERROR:", error);
      return res.status(500).json({ message: "Failed to remove the view." });
    }
  });

  /*
  | The documents the filters leave, as one ZIP (services/documentZip.ts).
  | Takes the filter bar's choices, and optionally `status` and `doc_type`.
  | Built file by file and sent as it is built, so the server never holds
  | the whole ZIP.
  |
  | `include_pictures=1` (Iteration 13) adds the pictures on the same
  | students' time-out notes and weekly reports (services/documentZip.ts
  | names them), counted in the same 500-file and 500 MB limits.
  */

  app.get("/api/coordinator/documents/zip", requireCoordinator, async (req, res) => {
    try {
      const read = readStudentFilters(req.query as Record<string, unknown>);
      if ("problem" in read) return res.status(400).json({ message: read.problem });
      const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
      if (status && !["Pending", "Approved", "Rejected"].includes(status)) {
        return res.status(400).json({ message: "That is not a document status." });
      }
      const docType = typeof req.query.doc_type === "string" ? req.query.doc_type.trim() : "";
      if (docType.length > 100) return res.status(400).json({ message: "That is not a requirement." });
      const withPictures = req.query.include_pictures === "1" || req.query.include_pictures === "true";
      // Migration 078: restricted (health and clearance) files only when asked for by name.
      const withRestricted = req.query.include_restricted === "1" || req.query.include_restricted === "true";

      const bound = bindFilters(
        `SELECT d.id, d.file_path, d.doc_type, d.original_filename, d.size_bytes::float AS size_bytes, s.name AS student_name,
                ${restrictedDocument("d")} AS restricted
         FROM documents d
         JOIN students s ON s.student_id = d.student_id
         WHERE ($1::text = '' OR d.status = $1) AND ($2::text = '' OR d.doc_type = $2)
           AND ($3::boolean OR NOT ${restrictedDocument("d")})${filterConditions(read.filters, "s")}
         ORDER BY s.name, d.doc_type, d.uploaded_at, d.id`,
        [status, docType, withRestricted],
        read.filters
      );
      const found = await pool.query<{
        id: number;
        file_path: string;
        doc_type: string;
        original_filename: string;
        size_bytes: number;
        student_name: string | null;
        restricted: boolean;
      }>(bound.text, bound.values);
      // The same students' pictures, when asked for. Never a concern's.
      type PictureRow = { file_path: string; mime_type: string; size_bytes: number; owner_type: string; entry_date: string | null; student_name: string | null };
      let pictures: PictureRow[] = [];
      if (withPictures) {
        const boundPictures = bindFilters(
          `SELECT p.file_path, p.mime_type, p.size_bytes::float AS size_bytes, p.owner_type, s.name AS student_name,
                  TO_CHAR(COALESCE(a.date, j.week_start), 'YYYY-MM-DD') AS entry_date
           FROM attachments p
           JOIN students s ON s.student_id = p.student_id
           LEFT JOIN attendance a ON p.owner_type = 'attendance' AND a.id = p.owner_id
           LEFT JOIN journals j ON p.owner_type = 'journal' AND j.id = p.owner_id
           WHERE p.removed_at IS NULL AND p.owner_type IN ('attendance', 'journal')${filterConditions(read.filters, "s")}
           ORDER BY s.name, COALESCE(a.date, j.week_start), p.owner_type, p.owner_id, p.position, p.id`,
          [],
          read.filters
        );
        pictures = (await pool.query<PictureRow>(boundPictures.text, boundPictures.values)).rows;
      }
      const bytes =
        found.rows.reduce((sum, row) => sum + (Number(row.size_bytes) || 0), 0) +
        pictures.reduce((sum, row) => sum + (Number(row.size_bytes) || 0), 0);
      const files = found.rows.length + pictures.length;
      const problem = zipProblem(files, bytes);
      if (problem) return res.status(files === 0 ? 404 : 413).json({ message: problem });

      const names = zipNames(found.rows);
      // What was asked for, in words, for the audit log.
      const filterText =
        [
          ...Object.entries(read.filters).filter(([key]) => key !== "scope").map(([key, value]) => `${key}=${value}`),
          status ? `status=${status}` : "",
          docType ? `doc_type=${docType}` : "",
          withPictures ? "include_pictures" : "",
        ]
          .filter(Boolean)
          .join("; ") || "none";

      res.status(200).type("application/zip").attachment(`internet-documents-${phClock(new Date()).date}.zip`);
      let failed = false;
      const zip = new Zip((error, chunk, final) => {
        if (error) {
          failed = true;
          res.destroy(error);
          return;
        }
        res.write(Buffer.from(chunk));
        if (final) res.end();
      });
      const missing: string[] = [];
      let sent = 0;
      for (const [index, row] of found.rows.entries()) {
        // The coordinator closed the page: stop reading files nobody is waiting for.
        if (failed || res.destroyed) return;
        let buffer: Buffer;
        try {
          buffer = (await readPrivateFile(nodePath.basename(row.file_path))).buffer;
        } catch {
          missing.push(names[index]);
          continue;
        }
        // Stored, not squeezed: PDFs and photos are compressed already.
        const entry = new ZipPassThrough(names[index]);
        zip.add(entry);
        entry.push(buffer, true);
        sent += 1;
        if (res.writableNeedDrain) await once(res, "drain");
      }
      const pictureNames = pictureZipNames(pictures);
      let picturesSent = 0;
      for (const [index, row] of pictures.entries()) {
        if (failed || res.destroyed) return;
        let buffer: Buffer;
        try {
          buffer = (await readPrivateFile(nodePath.basename(row.file_path))).buffer;
        } catch {
          missing.push(pictureNames[index]);
          continue;
        }
        const entry = new ZipPassThrough(pictureNames[index]);
        zip.add(entry);
        entry.push(buffer, true);
        picturesSent += 1;
        if (res.writableNeedDrain) await once(res, "drain");
      }
      if (missing.length > 0) {
        const note = new ZipPassThrough("NOT INCLUDED.txt");
        zip.add(note);
        note.push(
          Buffer.from(
            `These files are on record but could not be read from storage, so they are not in this ZIP:\r\n\r\n${missing.join("\r\n")}\r\n`
          ),
          true
        );
      }
      res.locals.auditNote = {
        filters: filterText,
        files: sent,
        pictures: picturesSent,
        missing: missing.length,
        bytes,
        restricted_included: withRestricted,
        restricted_documents: found.rows.filter((row) => row.restricted).map((row) => row.id),
      };
      zip.end();
      return undefined;
    } catch (error) {
      console.error("DOCUMENT ZIP ERROR:", error);
      if (res.headersSent) {
        res.destroy();
        return undefined;
      }
      return res.status(500).json({ message: "Failed to build the ZIP." });
    }
  });

  /*
  | What a term still needs before it can run. Every line is counted from
  | records; none is a box someone ticks.
  */

  app.get("/api/coordinator/terms/:id/setup", requireCoordinator, async (req, res) => {
    try {
      if (!/^[0-9]{1,9}$/.test(String(req.params.id))) return res.status(404).json({ message: "Term not found." });
      const checklist = await termSetup(pool, Number(req.params.id));
      if (!checklist) return res.status(404).json({ message: "Term not found." });
      return res.json(checklist);
    } catch (error) {
      console.error("GET TERM SETUP ERROR:", error);
      return res.status(500).json({ message: "Failed to check the term's setup." });
    }
  });

  /*
  | One weekly schedule for every student of a block. The preview changes
  | nothing: it says who has no schedule, who has this one already, and who
  | has a different one. Applying it always fills in those with none; those
  | with a different one are overwritten or left, as the coordinator chose.
  */

  type Standing = { student_id: string; name: string; state: "none" | "same" | "different"; current: string };

  /** How a student's pattern stands against the one about to be applied (weeks, anchor and every week's days). */
  const comparePattern = (current: ReadPattern, wanted: ReadPattern): Standing["state"] =>
    current.days.length === 0 ? "none" : patternKey(current) === patternKey(wanted) ? "same" : "different";

  // `db` is the pool for a look, or the transaction's own connection when
  // the answer decides what is written. With `lock`, the block's students
  // are held until that transaction ends, so two coordinators setting the
  // same block at once take turns instead of both writing.
  async function blockSchedules(
    blockId: number,
    wanted: ReadPattern,
    db: Pick<Pool, "query"> = pool,
    lock = false
  ) {
    const block = await db.query<{ name: string }>(
      `SELECT ${BLOCK_NAME_SQL} AS name FROM blocks b JOIN programs p ON p.id = b.program_id WHERE b.id = $1`,
      [blockId]
    );
    if (block.rows.length === 0) return null;
    // Task 4: only the block's students inside the coordinator's scope (the
    // block itself is checked before the route runs, auth/scope.ts).
    const inScope = traineeScopeSql(currentScope(), "s", 1);
    const students = await db.query<{ student_id: string; name: string; weeks: number; anchor: string | null }>(
      `SELECT s.student_id, s.name, COALESCE(s.schedule_weeks, 1)::int AS weeks, TO_CHAR(s.schedule_anchor, 'YYYY-MM-DD') AS anchor
       FROM students s WHERE s.block_id = $1 AND s.is_active = TRUE AND ${inScope.sql} ORDER BY s.name${lock ? " FOR UPDATE OF s" : ""}`,
      [blockId, ...inScope.values]
    );
    const rows = await db.query<{ student_id: string; week: number; day: string; start: string; end: string; lunchStart: string | null; lunchEnd: string | null }>(
      `SELECT student_id, COALESCE(week, 1)::int AS week, INITCAP(TRIM(day)) AS day, TO_CHAR(start_time, 'HH24:MI') AS start, TO_CHAR(end_time, 'HH24:MI') AS "end",
              TO_CHAR(lunch_start, 'HH24:MI') AS "lunchStart", TO_CHAR(lunch_end, 'HH24:MI') AS "lunchEnd"
       FROM ojt_schedule WHERE is_active = TRUE AND student_id = ANY($1::text[])`,
      [students.rows.map((row) => row.student_id)]
    );
    const standing: Standing[] = students.rows.map((student) => {
      const two = Number(student.weeks) === 2 && Boolean(student.anchor);
      const current: ReadPattern = {
        weeks: two ? 2 : 1,
        anchor: two ? student.anchor : null,
        days: rows.rows
          .filter((row) => sameId(row.student_id, student.student_id))
          .map((row) => ({ ...row, week: Number(row.week) === 2 ? 2 : 1, focus: null, hours: 0 }) as PatternDay),
      };
      return { student_id: student.student_id, name: student.name, state: comparePattern(current, wanted), current: current.days.length ? patternKey(current) : "" };
    });
    return { block: block.rows[0].name, students: standing };
  }

  const count = (rows: Standing[], state: Standing["state"]) => rows.filter((row) => row.state === state).length;

  app.post("/api/coordinator/blocks/:id/schedule/preview", requireCoordinator, async (req, res) => {
    try {
      if (!/^[0-9]{1,9}$/.test(String(req.params.id))) return res.status(404).json({ message: "Block not found." });
      const read = readPattern(req.body);
      if ("problem" in read) return res.status(400).json({ message: read.problem });
      if (read.days.length === 0) return res.status(400).json({ message: "Choose at least one working day." });
      const found = await blockSchedules(Number(req.params.id), read);
      if (!found) return res.status(404).json({ message: "Block not found." });
      return res.json({
        ...found,
        schedule: patternKey(read),
        none: count(found.students, "none"),
        same: count(found.students, "same"),
        different: count(found.students, "different"),
      });
    } catch (error) {
      console.error("PREVIEW BLOCK SCHEDULE ERROR:", error);
      return res.status(500).json({ message: "Failed to check the block's schedules." });
    }
  });

  app.put("/api/coordinator/blocks/:id/schedule", requireCoordinator, async (req, res) => {
    if (!/^[0-9]{1,9}$/.test(String(req.params.id))) return res.status(404).json({ message: "Block not found." });
    const read = readPattern(req.body);
    if ("problem" in read) return res.status(400).json({ message: read.problem });
    if (read.days.length === 0) return res.status(400).json({ message: "Choose at least one working day." });
    const existing = req.body?.existing;
    if (existing !== "overwrite" && existing !== "skip") {
      return res.status(400).json({ message: "Say whether students who already have a different schedule are overwritten or skipped." });
    }
    const client = await pool.connect();
    try {
      // Who is in the block, and what each has now, is read inside the
      // transaction that writes, on the same connection.
      await client.query("BEGIN");
      const found = await blockSchedules(Number(req.params.id), read, client, true);
      if (!found || found.students.length === 0) {
        await client.query("ROLLBACK");
        return found
          ? res.status(409).json({ message: `${found.block} has no active students to set a schedule for.` })
          : res.status(404).json({ message: "Block not found." });
      }
      const targets = found.students.filter((row) => row.state === "none" || (row.state === "different" && existing === "overwrite"));
      const ids = targets.map((row) => row.student_id);
      if (ids.length > 0) {
        await client.query(`UPDATE ojt_schedule SET is_active = FALSE WHERE is_active = TRUE AND student_id = ANY($1::text[])`, [ids]);
        // The block's pattern goes with its days: one week, or two from the anchor Monday.
        await client.query(
          `UPDATE students SET schedule_weeks = $2, schedule_anchor = $3 WHERE student_id = ANY($1::text[])`,
          [ids, read.weeks, read.anchor]
        );
        for (const day of read.days) {
          await client.query(
            `INSERT INTO ojt_schedule (student_id, week, day, start_time, end_time, focus, hours, is_active, lunch_start, lunch_end)
             SELECT student, $2, $3, $4, $5, $6, $7, TRUE, $8::time, $9::time FROM UNNEST($1::text[]) AS student`,
            [ids, day.week, day.day, day.start, day.end, day.focus, day.hours, day.lunchStart ?? null, day.lunchEnd ?? null]
          );
        }
      }
      await client.query("COMMIT");
      if (ids.length > 0) projectionsChanged(pool, ids, "schedule");

      for (const studentId of ids) {
        try {
          await deps.createNotification({
            studentId,
            title: "OJT schedule updated",
            message:
              read.weeks === 2
                ? `Your coordinator updated your OJT schedule. It now repeats every two weeks (${read.days.length} working days in each two).`
                : `Your coordinator updated your OJT schedule (${read.days.length} day${read.days.length === 1 ? "" : "s"} per week).`,
            type: "schedule",
          });
        } catch (error) {
          console.error("BLOCK SCHEDULE NOTIFICATION ERROR:", error);
        }
      }
      const skipped = existing === "skip" ? count(found.students, "different") : 0;
      const unchanged = count(found.students, "same");
      const people = (n: number) => `${n} student${n === 1 ? "" : "s"}`;
      return res.json({
        message:
          `Schedule set for ${people(ids.length)} of ${found.block}.` +
          (skipped > 0 ? ` ${people(skipped)} with a different schedule ${skipped === 1 ? "was" : "were"} left as ${skipped === 1 ? "it is" : "they are"}.` : "") +
          (unchanged > 0 ? ` ${people(unchanged)} already had it.` : ""),
        block: found.block,
        applied: ids.length,
        skipped,
        unchanged,
        schedule: patternKey(read),
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      console.error("SET BLOCK SCHEDULE ERROR:", error);
      return res.status(500).json({ message: "Failed to set the schedule. Nothing was changed." });
    } finally {
      client.release();
    }
  });
}

/** The most saved views one coordinator keeps. */
const MAX_VIEWS = 30;
