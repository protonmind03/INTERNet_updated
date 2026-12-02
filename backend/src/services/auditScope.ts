import { seesEveryone, traineeScopeSql, type Scope } from "../auth/scope";

/*
|--------------------------------------------------------------------------
| WHICH AUDIT ENTRIES A READER MAY SEE (Plan B Task 2)
|--------------------------------------------------------------------------
|
| An allowlist, not a blocklist. For a reader without a system grant (a
| coordinator; the administrator, whose student scope is empty) an entry
| shows only when:
|
|   it is about students, and every one of them is in the reader's scope.
|     Which students: ENTRY_STUDENTS below reads them from the entry: the student it names, the attendance log, appeal,
|     absence, document, journal, task, concern or upload it is about, the
|     students of a grade release (details.student_ids, or the older
|     "ID: grade" strings), a message thread's student party. A student it
|     cannot find hides the entry.
|   it is a message thread with no student in it, and the reader is one of
|     its two people.
|   it is about no student, and its kind is one of ABOUT_NO_STUDENT below.
|   a coordinator made it: their own actions (a document ZIP records only
|     its filters, not the students in it).
|
| Everything else is hidden. The Director (a system grant) reads the whole
| log. The administrator never sees an entry about a student (routes/
| admin.ts: no student content), but keeps the account, system and
| programme entries.
|
*/

/** Kinds of record that are about the programme or the office, never one student. */
export const ABOUT_NO_STUDENT = [
  "holiday", "term", "program", "college", "major", "requirement", "institution", "setting", "block",
  "announcement", "evaluation_form", "company", "company_request", "company_screening", "check_in",
  "coordinator", "director", "admin", "supervisor", "account", "role_grant",
  "backup", "system_notice", "audit_log",
] as const;

/*
| Which students an entry under alias a is about: NULL or an empty array,
| none; an array holding NULL, one that cannot be found. Written into the
| query (not a SQL function) so the planner turns each lookup into an index
| probe on the table's key (audit_entity_key, migration 095), a unique column
| or an indexed one (attendance.image_url, documents.file_path). Student ids
| come back trimmed, so they can be compared to students.student_id as is.
*/
const KEY = "audit_entity_key(a.entity_id)";
const KEPT_STUDENT = "NULLIF(TRIM(a.details ->> 'student_id'), '')";
const ofRecord = (table: string, column = "student_id") =>
  `ARRAY[COALESCE((SELECT ${column}::text FROM ${table} WHERE id = ${KEY}), ${KEPT_STUDENT})]`;
export const ENTRY_STUDENTS = `CASE
  WHEN a.action = 'grade.release' THEN COALESCE(
    (SELECT array_agg(TRIM(v)) FROM jsonb_array_elements_text(
       CASE WHEN jsonb_typeof(a.details -> 'student_ids') = 'array' THEN a.details -> 'student_ids' END) v),
    (SELECT array_agg(TRIM(split_part(v, ':', 1))) FROM jsonb_array_elements_text(
       CASE WHEN jsonb_typeof(a.details -> 'students') = 'array' THEN a.details -> 'students' END) v),
    ARRAY[NULL::text])
  WHEN a.entity_type = 'student' THEN ARRAY[TRIM(a.entity_id)]
  WHEN a.entity_type = 'attendance' THEN ${ofRecord("attendance")}
  WHEN a.entity_type = 'appeal' THEN ${ofRecord("attendance_appeals")}
  WHEN a.entity_type = 'absence' THEN ${ofRecord("absences")}
  WHEN a.entity_type = 'document' THEN ${ofRecord("documents")}
  WHEN a.entity_type = 'journal' THEN ${ofRecord("journals")}
  WHEN a.entity_type = 'task' THEN ${ofRecord("tasks")}
  WHEN a.entity_type = 'complaint' THEN ${ofRecord("complaints", "COALESCE(student_id, reported_student_id)")}
  WHEN a.entity_type = 'team_task' THEN COALESCE(
    (SELECT array_agg(student_id::text) FROM tasks WHERE group_task_id = ${KEY}), ARRAY[NULL::text])
  WHEN a.entity_type = 'upload' THEN ARRAY[COALESCE(
    (SELECT student_id::text FROM attendance WHERE image_url = '/uploads/' || a.entity_id LIMIT 1),
    (SELECT student_id::text FROM documents WHERE file_path = '/uploads/' || a.entity_id LIMIT 1))]
  WHEN a.entity_type = 'check_in' THEN COALESCE(
    (SELECT CASE WHEN student_id IS NULL THEN '{}'::text[] ELSE ARRAY[student_id::text] END
     FROM site_visits WHERE id = ${KEY}),
    ARRAY[NULL::text])
  WHEN a.entity_type = 'message_thread' THEN (
    SELECT array_remove(ARRAY[
      CASE WHEN t.party_a_role = 'student' THEN TRIM(t.party_a_id) END,
      CASE WHEN t.party_b_role = 'student' THEN TRIM(t.party_b_id) END,
      CASE WHEN t.context_type = 'student' THEN TRIM(t.context_id) END], NULL)
    FROM message_threads t WHERE t.id = ${KEY})
  WHEN ${KEPT_STUDENT} IS NOT NULL THEN ARRAY[${KEPT_STUDENT}]
  WHEN a.actor_role = 'student' THEN ARRAY[TRIM(a.actor_id)]
  ELSE NULL
END`;

export type AuditReader = { role: string; id: string; scope: Scope };

/**
 * " AND <the entry under alias a may be shown>", its values numbered after
 * paramOffset. Empty for a reader who sees everyone (a system grant).
 */
export function auditVisibilitySql(reader: AuditReader, paramOffset: number): { sql: string; values: unknown[] } {
  if (reader.role !== "admin" && seesEveryone(reader.scope)) return { sql: "", values: [] };
  const scope: Scope = reader.role === "admin" ? { kind: "none" } : reader.scope;
  const inScope = traineeScopeSql(scope, "s", paramOffset);
  const at = (n: number) => `$${paramOffset + inScope.values.length + n}`;
  // ENTRY_STUDENTS runs once per entry (the subquery's FROM, kept apart
  // by OFFSET 0 so the planner does not copy it into each use). The students
  // in scope are one set, hashed once per query.
  return {
    sql: `
      AND (${reader.role === "admin" ? "FALSE" : `(a.actor_role = ${at(1)}::text AND a.actor_id = ${at(2)}::text)`} OR (
        SELECT CASE
          WHEN COALESCE(cardinality(entry.students), 0) > 0 THEN NOT EXISTS (
            SELECT 1 FROM unnest(entry.students) AS named (student_id)
            WHERE named.student_id IS NULL OR NOT EXISTS (
              SELECT 1 FROM students s WHERE s.student_id = named.student_id AND ${inScope.sql}))
          WHEN a.entity_type = 'message_thread' THEN EXISTS (
            SELECT 1 FROM message_threads mt WHERE mt.id = audit_entity_key(a.entity_id)
              AND ((mt.party_a_role = ${at(1)}::text AND mt.party_a_id = ${at(2)}::text)
                OR (mt.party_b_role = ${at(1)}::text AND mt.party_b_id = ${at(2)}::text)))
          ELSE COALESCE(a.entity_type = ANY(${at(3)}::text[]), FALSE)
        END
        FROM (SELECT ${ENTRY_STUDENTS} AS students OFFSET 0) AS entry
      ))`,
    values: [...inScope.values, reader.role, reader.id, [...ABOUT_NO_STUDENT]],
  };
}
