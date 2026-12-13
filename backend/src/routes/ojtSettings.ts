/*
| The OJT requirements, and the coordinator's schedule management.
|
| G-4: cut out of server.ts unchanged. server.ts calls registerOjtSettingsRoutes at
| the same point in its route order as before.
*/
import type { Express } from "express";
import type { ServerDeps, AuthedRequest } from "../server";
import path from "path";
import { concernScopeCondition, scopeCondition } from "../auth/scope";
import { recordRestrictedDocumentAccess } from "../ops/privacy";
import { registerRequirementRoutes } from "./requirements";
import { appliesTo, attachItem, coordinatorReviews, oneOff, restrictedDocument, syncItemWithDocument } from "../services/deliverables";
import { markActed } from "../services/notificationKinds";
import { deletePrivateFile, readPrivateFile, savePrivateFile } from "../services/privateFileStore";
import { projectionsChanged } from "../services/projection";
import { readPattern } from "../services/schedules";
import { released } from "../services/taskRelease";
import { recordUpload, uploadQuota } from "../services/uploadQuota";
import { staleDecision } from "../services/versions";

export function registerOjtSettingsRoutes(app: Express, deps: Pick<ServerDeps, "createNotification" | "documentUpload" | "listQuery" | "notifyCoordinators" | "pool" | "requireCoordinator" | "requireRole" | "schedulePatternOf" | "studentScope">): void {
  const { createNotification, documentUpload, listQuery, notifyCoordinators, pool, requireCoordinator, requireRole, schedulePatternOf, studentScope } = deps;

  /*
  |--------------------------------------------------------------------------
  | OJT REQUIREMENTS (coordinator use case "Set OJT Requirements")
  |--------------------------------------------------------------------------
  |
  | Required documents are stored in ojt_requirements (migration 006) so the
  | coordinator can add, rename, reorder, or retire them without a code change.
  |
  */

  /** The active requirements, or with a student's id, those asked of that student (services/deliverables.ts). */
  async function getActiveRequirementNames(studentId?: string): Promise<string[]> {
    const result = studentId
      ? await pool.query<{ name: string }>(
          `SELECT r.name FROM ojt_requirements r JOIN students s ON s.student_id = $1
         WHERE r.is_active = TRUE AND ${appliesTo("r", "s")} ORDER BY r.sort_order, r.name`,
          [studentId]
        )
      : await pool.query<{ name: string }>(
          `SELECT name FROM ojt_requirements WHERE is_active = TRUE ORDER BY sort_order, name`
        );
    return result.rows.map((row) => row.name);
  }

  registerRequirementRoutes(app, { pool, requireRole, createNotification });

  /*
  |--------------------------------------------------------------------------
  | OJT SCHEDULE MANAGEMENT (coordinator)
  |--------------------------------------------------------------------------
  |
  | Students could only view a schedule; nothing in the app could create one.
  | The coordinator now sets each student's weekly OJT schedule.
  |
  */



  const SCHEDULE_DAYS = [
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
    "Sunday",
  ];

  app.get(
    "/api/coordinator/students/:studentId/schedule",
    requireCoordinator,
    async (req, res) => {
      try {
        const result = await pool.query(
          `
        SELECT id, student_id, COALESCE(week, 1)::int AS week, day,
               TO_CHAR(start_time, 'HH24:MI') AS start_time,
               TO_CHAR(end_time, 'HH24:MI') AS end_time,
               TO_CHAR(lunch_start, 'HH24:MI') AS lunch_start,
               TO_CHAR(lunch_end, 'HH24:MI') AS lunch_end,
               focus, hours, is_active
        FROM ojt_schedule
        WHERE student_id = $1 AND is_active = TRUE
        ORDER BY COALESCE(week, 1), array_position($2::text[], day::text), start_time
        `,
          [req.params.studentId, SCHEDULE_DAYS]
        );
        return res.json({ schedule: result.rows, pattern: await schedulePatternOf(String(req.params.studentId)) });
      } catch (error) {
        console.error("COORDINATOR GET SCHEDULE ERROR:", error);
        return res.status(500).json({ message: "Failed to load schedule." });
      }
    }
  );

  app.put(
    "/api/coordinator/students/:studentId/schedule",
    requireCoordinator,
    async (req, res) => {
      const { studentId } = req.params;
      // The same checks as a schedule set for a whole block (services/schedules.ts):
      // one week, or two taking turns from an anchor Monday.
      const read = readPattern(req.body);
      if ("problem" in read) return res.status(400).json({ message: read.problem });
      const clean = read.days;

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const student = await client.query(
          `SELECT 1 FROM students WHERE student_id = $1`,
          [studentId]
        );
        if (student.rows.length === 0) {
          await client.query("ROLLBACK");
          return res.status(404).json({ message: "Student not found." });
        }
        await client.query(
          `UPDATE ojt_schedule SET is_active = FALSE WHERE student_id = $1 AND is_active = TRUE`,
          [studentId]
        );
        await client.query(
          `UPDATE students SET schedule_weeks = $2, schedule_anchor = $3 WHERE student_id = $1`,
          [studentId, read.weeks, read.anchor]
        );
        for (const item of clean) {
          await client.query(
            `
          INSERT INTO ojt_schedule (student_id, week, day, start_time, end_time, focus, hours, is_active, lunch_start, lunch_end)
          VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8::time, $9::time)
          `,
            [studentId, item.week, item.day, item.start, item.end, item.focus, item.hours, item.lunchStart ?? null, item.lunchEnd ?? null]
          );
        }
        await client.query("COMMIT");
        projectionsChanged(pool, [String(studentId)], "schedule");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        console.error("COORDINATOR SAVE SCHEDULE ERROR:", error);
        return res.status(500).json({ message: "Failed to save schedule." });
      } finally {
        client.release();
      }

      try {
        await createNotification({
          studentId: String(studentId),
          title: "OJT schedule updated",
          message:
            read.weeks === 2
              ? `Your coordinator updated your OJT schedule. It now repeats every two weeks (${clean.length} working days in each two).`
              : `Your coordinator updated your OJT schedule (${clean.length} day${clean.length === 1 ? "" : "s"} per week).`,
          type: "schedule",
        });
        const owner = await pool.query<{ name: string; supervisor_id: string | null }>(
          `SELECT name, supervisor_id FROM students WHERE student_id = $1`,
          [studentId]
        );
        if (owner.rows[0]?.supervisor_id) {
          await createNotification({
            supervisorId: String(owner.rows[0].supervisor_id),
            title: "Intern schedule updated",
            message: `The OJT coordinator updated ${owner.rows[0].name}'s weekly schedule (${clean.length} day${clean.length === 1 ? "" : "s"} per week).`,
            type: "schedule",
          });
        }
      } catch (error) {
        console.error("SCHEDULE NOTIFICATION ERROR:", error);
      }

      return res.json({
        message: "Schedule saved.",
        weeklyHours: clean.reduce((sum, item) => sum + item.hours, 0),
      });
    }
  );

  app.post(
    "/api/documents",
    requireRole("student"),
    documentUpload.single("file"),
    uploadQuota(pool, "document", { record: false }),
    async (req, res) => {
      let uploadedFileName: string | undefined;
      let documentSaved = false;
      const auth = (req as AuthedRequest).auth;
      if (!auth || auth.role !== "student") {
        return res.status(401).json({ message: "Student login is required." });
      }

      if (!req.file) {
        return res.status(400).json({ message: "Select a document to upload." });
      }

      const docType = String(req.body.doc_type || "").trim();
      let activeRequirements: string[];
      try {
        activeRequirements = await getActiveRequirementNames(auth.id);
      } catch (error) {
        console.error("LOAD OJT REQUIREMENTS ERROR:", error);
        return res.status(500).json({ message: "Failed to load OJT requirements." });
      }
      if (!activeRequirements.includes(docType)) {
        return res.status(400).json({ message: "Select a valid document type." });
      }

      try {
        const studentResult = await pool.query(
          `SELECT supervisor_id FROM students WHERE student_id = $1 AND is_active = TRUE`,
          [auth.id]
        );
        if (studentResult.rows.length === 0) {
          return res.status(403).json({ message: "Student account is unavailable." });
        }
        // Whoever reviews this requirement is told: the supervisor, unless it says the coordinator.
        const reviewer = await pool.query<{ reviewer_role: string }>(
          `SELECT reviewer_role FROM ojt_requirements WHERE name = $1`,
          [docType]
        );
        const coordinatorReviewsIt = reviewer.rows[0]?.reviewer_role === "coordinator";
        // Only a document the supervisor reviews needs one: medical results and
        // clearances come before a company is assigned (migration 078).
        if (!coordinatorReviewsIt && !studentResult.rows[0].supervisor_id) {
          return res.status(409).json({
            message: "No supervisor is assigned to this account yet. Ask your OJT coordinator to assign one, then upload it again.",
          });
        }

        uploadedFileName = await savePrivateFile(req.file);
        const result = await pool.query(
          `
        INSERT INTO documents
          (student_id, doc_type, original_filename, file_path, mime_type, size_bytes)
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING id, student_id, doc_type, original_filename, mime_type,
                  size_bytes, status, review_notes, uploaded_at, reviewed_at
        `,
          [
            auth.id,
            docType,
            path.basename(req.file.originalname),
            uploadedFileName,
            req.file.mimetype,
            req.file.size,
          ]
        );
        documentSaved = true;

        // Uploaded for one week of a weekly deliverable: that week now points at this file.
        if (req.body.item_id !== undefined) {
          await attachItem(pool, auth.id, req.body.item_id, docType, result.rows[0].id).catch((error) =>
            console.error("ATTACH DELIVERABLE ITEM ERROR:", error)
          );
        }

        if (coordinatorReviewsIt) {
          await notifyCoordinators({ studentId: String(auth.id) }, {
            title: "Document submitted for review",
            message: `A student uploaded ${docType} (${path.basename(req.file.originalname)}), which the coordinator reviews.`,
            type: "document",
            entity: { type: "document", id: result.rows[0].id },
            link: "/coordinator/documents",
          });
        } else {
          await createNotification({
            supervisorId: studentResult.rows[0].supervisor_id,
            title: "Document submitted for review",
            message: `A student uploaded ${docType} (${path.basename(req.file.originalname)}) for review.`,
            type: "document",
            entity: { type: "document", id: result.rows[0].id },
          });
        }

        // Counted against the student's room for uploads, under its own id.
        await recordUpload(pool, "student", String(result.rows[0].student_id), "document", Number(result.rows[0].size_bytes), {
          table: "documents",
          id: Number(result.rows[0].id),
        }).catch((ledgerError) => console.error("UPLOAD LEDGER ERROR:", ledgerError));

        await markActed(pool, String(result.rows[0].student_id), { titles: ["Requirement due", "New document required"] });
        return res.status(201).json({
          message: "Document uploaded and submitted for review.",
          document: result.rows[0],
        });
      } catch (error) {
        if (uploadedFileName && !documentSaved) {
          await deletePrivateFile(uploadedFileName).catch((cleanupError) => {
          console.error("FAILED TO REMOVE DOCUMENT AFTER UPLOAD ERROR:", cleanupError);
          });
        }
        console.error("UPLOAD STUDENT DOCUMENT ERROR:", error);
        return res.status(500).json({
          message: "Failed to upload document.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  app.get(
    "/api/documents/student",
    requireRole("student"),
    async (req, res) => {
      const auth = (req as AuthedRequest).auth;
      if (!auth || auth.role !== "student") {
        return res.status(401).json({ message: "Student login is required." });
      }

      try {
        const result = await pool.query(
          `
        SELECT id, student_id, doc_type, original_filename, mime_type,
               size_bytes, status, review_notes, uploaded_at, reviewed_at
        FROM documents
        WHERE student_id = $1
        ORDER BY uploaded_at DESC, id DESC
        `,
          [auth.id]
        );
        return res.json({ documents: result.rows });
      } catch (error) {
        console.error("GET STUDENT DOCUMENTS ERROR:", error);
        return res.status(500).json({
          message: "Failed to load documents.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  // scope: own interns only: s.supervisor_id = $1, bound to the signed-in supervisor's id (homes.test.cjs).
  app.get(
    "/api/documents/supervisor",
    requireRole("supervisor"),
    async (req, res) => {
      const auth = (req as AuthedRequest).auth;
      if (!auth || auth.role !== "supervisor") {
        return res.status(401).json({ message: "Supervisor login is required." });
      }

      try {
        const result = await pool.query(
          `
        SELECT d.id, d.student_id, s.name AS student_name, d.doc_type,
               d.original_filename, d.mime_type, d.size_bytes, d.status,
               d.review_notes, d.uploaded_at, d.reviewed_at, d.version
        FROM documents d
        INNER JOIN students s ON s.student_id = d.student_id
        WHERE s.supervisor_id = $1
          AND s.is_active = TRUE
          -- A deliverable the coordinator reviews is not in the supervisor's queue,
          -- and a restricted (health or clearance) document is never shown (migration 078).
          AND NOT ${coordinatorReviews("d")}
          AND NOT ${restrictedDocument("d")}
        ORDER BY CASE WHEN d.status = 'Pending' THEN 0 ELSE 1 END,
                 d.uploaded_at DESC, d.id DESC
        `,
          [auth.id]
        );
        return res.json({ documents: result.rows });
      } catch (error) {
        console.error("GET SUPERVISOR DOCUMENTS ERROR:", error);
        return res.status(500).json({
          message: "Failed to load documents for review.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  // Coordinator oversight: every submitted document, plus how far each active
  // student is through the active OJT requirements. Read-only; reviewing a
  // document stays with the student's supervisor.
  // scope: studentScope() reads the reader's scope into the filters; documents and progress take scope.ofStudent / scope.sql; the requirement names carry no trainee (homes.test.cjs).
  app.get(
    "/api/coordinator/documents",
    requireCoordinator,
    async (req, res) => {
      try {
        const scope = studentScope(req.query);
        if ("problem" in scope) return res.status(400).json({ message: scope.problem });
        const listed = scope.bind(
            `
          SELECT d.id, d.student_id, s.name AS student_name, s.program,
                 s.company, sup.name AS supervisor_name, d.doc_type,
                 d.original_filename, d.mime_type, d.size_bytes, d.status,
                 d.review_notes, d.uploaded_at, d.reviewed_at, d.version,
                 CASE WHEN ${coordinatorReviews("d")} THEN 'coordinator' ELSE 'supervisor' END AS reviewer_role,
                 -- Phase 2.4: the day its hard copy came in, if it has.
                 (SELECT TO_CHAR(h.received_on, 'YYYY-MM-DD') FROM hard_copies h
                   WHERE h.record_type = 'document' AND h.record_id = d.id) AS hard_copy_received_on
          FROM documents d
          LEFT JOIN students s ON s.student_id = d.student_id
          LEFT JOIN supervisors sup ON sup.supervisor_id = s.supervisor_id
          WHERE TRUE${scope.ofStudent("d.student_id")}
          ORDER BY d.uploaded_at DESC, d.id DESC
          `
        );
        const [documents, progress, requirements] = await Promise.all([
          listQuery(req, { order: "uploaded_at DESC, id DESC", search: ["student_name", "student_id", "doc_type", "original_filename", "company"], status: "status", date: "uploaded_at" }, listed.text, listed.values),
          scope.query(
            `
          SELECT s.student_id, s.name, s.program, s.company,
                 sup.name AS supervisor_name,
                 MAX(col.name) AS college, MAX(prog.name) AS program_name,
                 MAX(CASE WHEN blk.id IS NULL THEN NULL
                          ELSE bprog.short_code || ' ' || blk.year_level || UPPER(TRIM(blk.section)) END) AS block,
                 COUNT(DISTINCT d.doc_type)
                   FILTER (WHERE d.status = 'Approved')::int AS approved,
                 COUNT(DISTINCT d.doc_type)
                   FILTER (WHERE d.status = 'Pending')::int AS pending,
                 COUNT(DISTINCT d.doc_type)
                   FILTER (WHERE d.status = 'Rejected')::int AS rejected,
                 COALESCE(
                   ARRAY_AGG(DISTINCT d.doc_type)
                     FILTER (WHERE d.status = 'Approved'),
                   '{}'
                 ) AS approved_types,
                 -- The documents asked of this student: not every requirement is everyone's.
                 ARRAY(
                   SELECT r.name FROM ojt_requirements r
                   WHERE r.is_active = TRUE AND ${oneOff("r")} AND ${appliesTo("r", "s")}
                   ORDER BY r.sort_order, r.name
                 ) AS asked_types
          FROM students s
          LEFT JOIN supervisors sup ON sup.supervisor_id = s.supervisor_id
          LEFT JOIN programs prog ON prog.id = s.program_id
          LEFT JOIN colleges col ON col.id = prog.college_id
          LEFT JOIN blocks blk ON blk.id = s.block_id
          LEFT JOIN programs bprog ON bprog.id = blk.program_id
          LEFT JOIN documents d
            ON d.student_id = s.student_id
           AND d.doc_type IN (
             SELECT name FROM ojt_requirements r WHERE r.is_active = TRUE AND ${oneOff("r")}
           )
          WHERE s.is_active = TRUE${scope.sql}
          GROUP BY s.student_id, s.name, s.program, s.company, sup.name, s.program_id, s.block_id, s.sex
          ORDER BY s.name
          `
          ),
          pool.query(
            `SELECT name FROM ojt_requirements r
           WHERE r.is_active = TRUE AND ${oneOff("r")} ORDER BY sort_order, name`
          ),
        ]);

        const requirementNames: string[] = requirements.rows.map(
          (row) => row.name
        );
        return res.json({
          requirements: requirementNames,
          documents: documents.rows,
          ...documents.page,
          students: progress.rows.map((row) => ({
            student_id: row.student_id,
            name: row.name,
            program: row.program,
            company: row.company,
            supervisor_name: row.supervisor_name,
            college: row.college,
            program_name: row.program_name,
            block: row.block,
            // Counted over what is asked of this student.
            approved: (row.asked_types as string[]).filter((name) => row.approved_types.includes(name)).length,
            pending: row.pending,
            rejected: row.rejected,
            required: (row.asked_types as string[]).length,
            missing: (row.asked_types as string[]).filter(
              (name) => !row.approved_types.includes(name)
            ),
          })),
        });
      } catch (error) {
        console.error("GET COORDINATOR DOCUMENTS ERROR:", error);
        return res.status(500).json({
          message: "Failed to load submitted documents.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  app.patch(
    "/api/documents/:documentId/review",
    // The supervisor reviews their interns' documents. The coordinator may
    // review only for a student who has no active supervisor to do it.
    requireRole(["supervisor", "coordinator"]),
    async (req, res) => {
      const auth = (req as AuthedRequest).auth;
      if (!auth || (auth.role !== "supervisor" && auth.role !== "coordinator")) {
        return res.status(401).json({ message: "Supervisor login is required." });
      }

      const documentId = Number(req.params.documentId);
      const status = req.body.status;
      const reviewNotes = String(req.body.review_notes || "").trim();
      if (
        !Number.isSafeInteger(documentId) ||
        documentId < 1 ||
        !["Approved", "Rejected"].includes(status)
      ) {
        return res.status(400).json({ message: "Invalid document review." });
      }
      if (status === "Rejected" && !reviewNotes) {
        return res.status(400).json({
          message: "A reason is required when rejecting a document.",
        });
      }

      try {
        // Iteration 12: decided by someone else since it was opened? Say so, with how it is now.
        const stale = await staleDecision(pool, "document", documentId, req.body, auth);
        if (stale) return res.status(409).json(stale);
        const result = await pool.query(
          `
        UPDATE documents d
        SET status = $1,
            review_notes = $2,
            reviewed_by_supervisor_id = CASE WHEN $5::text = 'supervisor' THEN $3 ELSE NULL END,
            reviewed_at = NOW()
        FROM students s
        WHERE d.id = $4
          AND s.student_id = d.student_id
          AND d.status = 'Pending'
          AND (
            ($5::text = 'supervisor' AND s.supervisor_id = $3 AND NOT ${coordinatorReviews("d")})
            OR (
              $5::text = 'coordinator'
              AND (
                -- A deliverable the coordinator reviews, or a student with nobody else to review theirs.
                ${coordinatorReviews("d")}
                OR NOT EXISTS (
                  SELECT 1 FROM supervisors sup
                  WHERE sup.supervisor_id = s.supervisor_id AND sup.is_active = TRUE
                )
              )
            )
          )
        RETURNING d.id, d.student_id, d.doc_type, d.status, d.review_notes,
                  d.reviewed_at
        `,
          [
            status,
            reviewNotes || null,
            auth.id,
            documentId,
            auth.role,
          ]
        );

        if (result.rows.length === 0) {
          const current = await pool.query<{ status: string; coordinators: boolean }>(
            `SELECT d.status, ${coordinatorReviews("d")} AS coordinators
           FROM documents d JOIN students s ON s.student_id = d.student_id
           WHERE d.id = $1 AND ($3::text = 'coordinator' OR s.supervisor_id = $2)`,
            [documentId, auth.id, auth.role]
          );
          if (current.rows.length > 0) {
            return res.status(409).json({
              message:
                current.rows[0].status !== "Pending"
                  ? "This document is no longer waiting for review. It was already reviewed."
                  : current.rows[0].coordinators
                    ? "The OJT coordinator reviews this requirement."
                    : "This student has an active supervisor, who reviews their documents.",
            });
          }
          return res.status(404).json({
            message: "Pending document not found for your assigned interns.",
          });
        }

        const document = result.rows[0];
        // One week of a weekly deliverable says what its file says.
        await syncItemWithDocument(pool, document.id).catch((error) =>
          console.error("SYNC DELIVERABLE ITEM ERROR:", error)
        );
        await createNotification({
          studentId: document.student_id,
          entity: { type: "document", id: document?.id },
          title: `Document ${status.toLowerCase()}`,
          message: reviewNotes
            ? `${document.doc_type}: ${reviewNotes}`
            : `${document.doc_type} was approved.`,
          type: "document",
        });

        return res.json({ message: "Document review saved.", document });
      } catch (error) {
        console.error("REVIEW STUDENT DOCUMENT ERROR:", error);
        return res.status(500).json({
          message: "Failed to save document review.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  app.get(
    "/api/documents/:documentId/file",
    requireRole(["student", "supervisor", "coordinator", "director"]),
    async (req, res) => {
      const auth = (req as AuthedRequest).auth;
      if (!auth) {
        return res.status(401).json({ message: "Login is required." });
      }

      const documentId = Number(req.params.documentId);
      if (!Number.isSafeInteger(documentId) || documentId < 1) {
        return res.status(400).json({ message: "Invalid document ID." });
      }

      try {
        const result = await pool.query(
          `
        SELECT d.file_path, d.original_filename, d.mime_type, d.student_id, d.doc_type,
               ${restrictedDocument("d")} AS restricted
        FROM documents d
        LEFT JOIN students s ON s.student_id = d.student_id
        WHERE d.id = $1
          AND (
            ($2 = 'student' AND d.student_id = $3)
            -- A supervisor never opens a restricted (health or clearance) document.
            OR ($2 = 'supervisor' AND s.supervisor_id = $3 AND NOT ${restrictedDocument("d")})
            OR $2 = 'coordinator'
            -- Phase 1.6: the OJT Director reads every record (and every restricted opening is audited).
            OR $2 = 'director'
          )
        `,
          [documentId, auth.role, auth.id]
        );
        if (result.rows.length === 0) {
          return res.status(404).json({ message: "Document not found." });
        }

        const fileName = path.basename(result.rows[0].file_path);
        const downloadName = String(result.rows[0].original_filename)
          .replace(/[\r\n"]/g, "_")
          .trim();
        const file = await readPrivateFile(fileName);
        // For the audit log: a coordinator opening any document, and anyone
        // opening a restricted one, every time (services/audit.ts).
        res.locals.auditNote = {
          student_id: result.rows[0].student_id,
          doc_type: result.rows[0].doc_type,
          restricted: result.rows[0].restricted === true,
        };
        return res
          .type(file.contentType || result.rows[0].mime_type)
          .attachment(downloadName)
          .send(file.buffer);
      } catch (error) {
        console.error("GET STUDENT DOCUMENT FILE ERROR:", error);
        const statusCode =
          typeof error === "object" && error !== null && "statusCode" in error
            ? Number(error.statusCode)
            : 0;
        return res.status(statusCode === 404 ? 404 : 500).json({
          message:
            statusCode === 404
              ? "Document file is unavailable."
              : "Failed to retrieve document.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  app.get(
    "/api/uploads/:filename",
    requireRole(["coordinator", "supervisor", "student"]),
    async (request, res) => {
      const req = request as AuthedRequest;
      const auth = req.auth;
      const filename = req.params.filename;

      if (
        !auth ||
        typeof filename !== "string" ||
        filename !== path.basename(filename) ||
        !/^(?:\d+-[a-f0-9]{12}|\d+-\d+|[a-f0-9-]{36})\.[a-z0-9]{1,10}$/i.test(filename) ||
        filename.includes("\0")
      ) {
        return res.status(400).json({ message: "Invalid uploaded file name." });
      }

      const storedPath = `/uploads/${filename}`;

      try {
        // Phase 1.6: a scoped coordinator opens only their own students' files (values $4, $5).
        const scopeForUploads = scopeCondition("concerning.student_id", 3);
        const uploadScopeValues = scopeForUploads.values;
        const uploadScope = (studentColumn: string) =>
          scopeForUploads.sql
            ? ` AND EXISTS (SELECT 1 FROM (SELECT ${studentColumn} AS student_id) concerning WHERE TRUE${scopeForUploads.sql})`
            : "";
        // A concern's evidence: the concern inside the scope (concernScopeSql), the same values.
        const concernUploadScope = concernScopeCondition("c", 3).sql;
        const result = await pool.query(
          `
        SELECT
          (
            EXISTS (
              SELECT 1
              FROM attendance a
              WHERE a.image_url = $2
                AND (
                  ($1 = 'coordinator'${uploadScope("a.student_id")})
                  OR
                  ($1 = 'student' AND a.student_id = $3)
                  OR (
                    $1 = 'supervisor'
                    AND EXISTS (
                      SELECT 1
                      FROM students s
                      WHERE s.student_id = a.student_id
                        AND s.supervisor_id = $3
                    )
                  )
                )
            )
            OR EXISTS (
              SELECT 1
              FROM tasks t
              WHERE (t.submission_file = $2 OR t.attachment_file = $2)
                AND (
                  ($1 = 'coordinator'${uploadScope("t.student_id")})
                  OR
                  ($1 = 'student' AND t.student_id = $3 AND ${released("t.")})
                  OR (
                    $1 = 'supervisor'
                    AND EXISTS (
                      SELECT 1 FROM students s
                      WHERE s.student_id = t.student_id AND s.supervisor_id = $3
                    )
                  )
                )
            )
            OR EXISTS (
              SELECT 1
              FROM complaints c
              WHERE c.evidence_url = $2
                AND (
                  ($1 = 'coordinator'${concernUploadScope})
                  OR
                  ($1 = 'student' AND c.student_id = $3)
                  OR ($1 = 'supervisor' AND c.filed_by_supervisor_id = $3)
                )
            )
          ) AS authorized
        `,
          [auth.role, storedPath, auth.id, ...uploadScopeValues]
        );

        if (!result.rows[0]?.authorized) {
          return res.status(404).json({ message: "Uploaded file not found." });
        }

        // Plan D Task 10: opening a restricted document writes an access log row.
        const restricted = await pool.query<{ id: number; doc_type: string; student_id: string }>(
          `SELECT d.id::int AS id, d.doc_type, d.student_id
         FROM documents d
         WHERE (d.file_path = $1 OR d.file_path = $2) AND ${restrictedDocument("d")}
         LIMIT 1`,
          [filename, storedPath]
        );
        if (restricted.rows.length > 0) {
          const doc = restricted.rows[0];
          void recordRestrictedDocumentAccess(pool, {
            actorRole: auth.role,
            actorId: String(auth.id),
            documentId: doc.id,
            docType: doc.doc_type,
            studentId: doc.student_id,
          }).catch(() => undefined);
        }

        const file = await readPrivateFile(filename);
        return res
          .type(file.contentType || "application/octet-stream")
          .attachment(filename)
          .send(file.buffer);
      } catch (error) {
        console.error("GET AUTHORIZED UPLOAD ERROR:", error);
        const statusCode =
          typeof error === "object" && error !== null && "statusCode" in error
            ? Number(error.statusCode)
            : 0;
        return res.status(statusCode === 404 ? 404 : 500).json({
          message:
            statusCode === 404
              ? "Uploaded file is unavailable."
              : "Failed to retrieve uploaded file.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );
}
