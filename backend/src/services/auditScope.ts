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
|     Which students: audit_entry_students() (migration 095) reads them
|     from the entry: the student it names, the attendance log, appeal,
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
  return {
    sql: `
      AND (${reader.role === "admin" ? "FALSE" : `(a.actor_role = ${at(1)}::text AND a.actor_id = ${at(2)}::text)`} OR CASE
        WHEN COALESCE(cardinality(audit_entry_students(a)), 0) > 0 THEN NOT EXISTS (
          SELECT 1 FROM unnest(audit_entry_students(a)) AS named (student_id)
          WHERE named.student_id IS NULL OR NOT EXISTS (
            SELECT 1 FROM students s WHERE TRIM(s.student_id::text) = TRIM(named.student_id) AND ${inScope.sql}))
        WHEN a.entity_type = 'message_thread' THEN EXISTS (
          SELECT 1 FROM message_threads t WHERE t.id::text = a.entity_id
            AND ((t.party_a_role = ${at(1)}::text AND t.party_a_id = ${at(2)}::text)
              OR (t.party_b_role = ${at(1)}::text AND t.party_b_id = ${at(2)}::text)))
        ELSE COALESCE(a.entity_type = ANY(${at(3)}::text[]), FALSE)
      END)`,
    values: [...inScope.values, reader.role, reader.id, [...ABOUT_NO_STUDENT]],
  };
}
