import PizZip from "pizzip";
import type { Pool } from "pg";

/*
|--------------------------------------------------------------------------
| PRIVACY TOOLS: DATA SUBJECT REQUESTS & ACCESS LOGS (Plan D Task 10)
|--------------------------------------------------------------------------
|
| Implements RA 10173 data-subject workflows backed by `data_requests`
| (migration 106):
|   - Export as ZIP containing ONLY the subject's own records.
|   - Deletion with legal-retention check (refuses when recent educational
|     records / attendance / active deployments fall within the 5-year
|     institutional retention window).
|   - Restricted-document access logging into the immutable `audit_log`.
|
*/

export type SubjectKind = "student" | "supervisor" | "coordinator" | "director";
export type DataRequestKind = "export" | "delete";

const VALID_SUBJECT_KINDS = new Set<SubjectKind>(["student", "supervisor", "coordinator", "director"]);
const VALID_REQUEST_KINDS = new Set<DataRequestKind>(["export", "delete"]);
const LEGAL_RETENTION_YEARS = 5;

export function isSubjectKind(v: unknown): v is SubjectKind {
  return typeof v === "string" && VALID_SUBJECT_KINDS.has(v as SubjectKind);
}

export function isDataRequestKind(v: unknown): v is DataRequestKind {
  return typeof v === "string" && VALID_REQUEST_KINDS.has(v as DataRequestKind);
}

export async function createDataRequest(
  pool: Pick<Pool, "query">,
  input: { subjectKind: SubjectKind; subjectId: string; kind: DataRequestKind; reason: string }
) {
  const inserted = await pool.query(
    `INSERT INTO data_requests (subject_kind, subject_id, kind, status, reason)
     VALUES ($1, $2, $3, 'open', $4)
     RETURNING id::int AS id, subject_kind, subject_id, kind, status, reason, handled_by, created_at, completed_at`,
    [input.subjectKind, input.subjectId.trim(), input.kind, input.reason.trim().slice(0, 500)]
  );
  return inserted.rows[0];
}

export async function listDataRequests(pool: Pick<Pool, "query">) {
  const found = await pool.query(
    `SELECT id::int AS id, subject_kind, subject_id, kind, status, reason, handled_by, created_at, completed_at
     FROM data_requests
     ORDER BY created_at DESC, id DESC
     LIMIT 100`
  );
  return found.rows;
}

export async function exportSubjectZip(
  pool: Pick<Pool, "query">,
  subject: { subjectKind: SubjectKind; subjectId: string }
): Promise<Buffer> {
  const zip = new PizZip();
  if (subject.subjectKind === "student") {
    const profile = (
      await pool.query(
        `SELECT student_id, name, email, campus_id, required_hours, privacy_consent_at, privacy_consent_version
         FROM students WHERE student_id = $1`,
        [subject.subjectId]
      )
    ).rows[0] ?? null;
    const attendance = (
      await pool.query(
        `SELECT id, student_id, date, time_in, time_out, hours, status FROM attendance WHERE student_id = $1 ORDER BY date DESC`,
        [subject.subjectId]
      )
    ).rows;
    const journals = (
      await pool.query(
        `SELECT id, student_id, status, updated_at FROM journals WHERE student_id = $1 ORDER BY id DESC`,
        [subject.subjectId]
      )
    ).rows;
    const documents = (
      await pool.query(
        `SELECT id, student_id, doc_type, original_filename, status, uploaded_at FROM documents WHERE student_id = $1 ORDER BY id DESC`,
        [subject.subjectId]
      )
    ).rows;
    const deployments = (
      await pool.query(
        `SELECT id, student_id, company_id, start_date, end_date, required_hours, status FROM deployments WHERE student_id = $1 ORDER BY id DESC`,
        [subject.subjectId]
      )
    ).rows;

    zip.file("profile.json", JSON.stringify(profile, null, 2));
    zip.file("attendance.json", JSON.stringify(attendance, null, 2));
    zip.file("journals.json", JSON.stringify(journals, null, 2));
    zip.file("documents.json", JSON.stringify(documents, null, 2));
    zip.file("deployments.json", JSON.stringify(deployments, null, 2));
  } else if (subject.subjectKind === "supervisor") {
    const profile = (
      await pool.query(
        `SELECT supervisor_id, name, email, company, position, is_active FROM supervisors WHERE supervisor_id = $1`,
        [subject.subjectId]
      )
    ).rows[0] ?? null;
    zip.file("profile.json", JSON.stringify(profile, null, 2));
  } else if (subject.subjectKind === "coordinator") {
    const profile = (
      await pool.query(
        `SELECT coordinator_id, name, email, department, is_active FROM coordinators WHERE coordinator_id = $1`,
        [subject.subjectId]
      )
    ).rows[0] ?? null;
    zip.file("profile.json", JSON.stringify(profile, null, 2));
  } else {
    const profile = (
      await pool.query(
        `SELECT director_id, name, email, is_active FROM ojt_directors WHERE director_id = $1`,
        [subject.subjectId]
      )
    ).rows[0] ?? null;
    zip.file("profile.json", JSON.stringify(profile, null, 2));
  }

  return zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
}

export async function processDeletionRequest(
  pool: Pick<Pool, "query">,
  requestId: number,
  actor: { role: string; id: string }
): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
  const found = await pool.query<{
    id: number;
    subject_kind: SubjectKind;
    subject_id: string;
    kind: DataRequestKind;
    status: string;
  }>(`SELECT id::int AS id, subject_kind, subject_id, kind, status FROM data_requests WHERE id = $1`, [requestId]);
  if (found.rows.length === 0) {
    return { ok: false, status: 404, message: "Privacy request not found." };
  }
  const req = found.rows[0];
  if (req.kind !== "delete") {
    return { ok: false, status: 400, message: "This request is not a deletion request." };
  }

  // Legal retention check (RA 10173 / PSU academic OJT records kept for 5 years).
  if (req.subject_kind === "student") {
    const recentAtt = await pool.query(
      `SELECT 1 FROM attendance WHERE student_id = $1 AND date >= CURRENT_DATE - make_interval(years => $2) LIMIT 1`,
      [req.subject_id, LEGAL_RETENTION_YEARS]
    );
    const activeDep = await pool.query(
      `SELECT 1 FROM deployments WHERE student_id = $1 AND (end_date IS NULL OR end_date >= CURRENT_DATE - make_interval(years => $2)) LIMIT 1`,
      [req.subject_id, LEGAL_RETENTION_YEARS]
    );
    if (recentAtt.rows.length > 0 || activeDep.rows.length > 0) {
      const reason = `Deletion refused: academic OJT records are subject to the ${LEGAL_RETENTION_YEARS}-year legal retention period.`;
      await pool.query(
        `UPDATE data_requests SET status = 'refused', handled_by = $2, reason = $3, completed_at = NOW() WHERE id = $1`,
        [requestId, actor.id, reason]
      );
      await pool.query(
        `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
         VALUES ($1, $2, 'data_deletion_refused', 'data_request', $3, $4::jsonb)`,
        [actor.role, actor.id, String(requestId), JSON.stringify({ subject_kind: req.subject_kind, subject_id: req.subject_id, reason })]
      );
      return { ok: false, status: 409, message: reason };
    }
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [req.subject_id]);
  }

  await pool.query(
    `UPDATE data_requests SET status = 'completed', handled_by = $2, completed_at = NOW() WHERE id = $1`,
    [requestId, actor.id]
  );
  await pool.query(
    `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
     VALUES ($1, $2, 'data_deletion_completed', 'data_request', $3, $4::jsonb)`,
    [actor.role, actor.id, String(requestId), JSON.stringify({ subject_kind: req.subject_kind, subject_id: req.subject_id })]
  );
  return { ok: true };
}

export async function recordRestrictedDocumentAccess(
  pool: Pick<Pool, "query">,
  input: { actorRole: string; actorId: string; documentId: number; docType: string; studentId: string }
): Promise<void> {
  await pool.query(
    `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
     VALUES ($1, $2, 'restricted_document_accessed', 'document', $3, $4::jsonb)`,
    [
      input.actorRole,
      input.actorId,
      String(input.documentId),
      JSON.stringify({ doc_type: input.docType, student_id: input.studentId }),
    ]
  );
}
