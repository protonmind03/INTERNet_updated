import type { Scope } from "../../auth/scope";
import { defineRegistry, type ScopeFragment } from "../registry";

/**
 * Scope predicate directly on `trainee_facts` (aliased `tf`), mirroring
 * `traineeScopeSql` in `auth/scope.ts` (fail-closed: admin / no grant = FALSE).
 */
export function traineeFactsScopeSql(scope: Scope, alias = "tf", offset = 0): ScopeFragment {
  if (scope.kind === "none") return { sql: "FALSE", values: [] };
  if (scope.kind === "student") {
    return { sql: `${alias}.student_id = $${offset + 1}`, values: [scope.studentId] };
  }
  if (scope.kind === "supervisor") {
    return { sql: `${alias}.supervisor_id = $${offset + 1}`, values: [scope.supervisorId] };
  }
  if (scope.system) return { sql: "TRUE", values: [] };

  const values: unknown[] = [];
  const orParts: string[] = [];
  const push = (v: unknown) => {
    values.push(v);
    return `$${offset + values.length}`;
  };
  if (scope.campuses.length > 0) orParts.push(`${alias}.campus_id = ANY(${push(scope.campuses)}::int[])`);
  if (scope.colleges.length > 0) orParts.push(`${alias}.college_id = ANY(${push(scope.colleges)}::int[])`);
  if (scope.programs.length > 0) orParts.push(`${alias}.program_id = ANY(${push(scope.programs)}::int[])`);
  if (scope.sections.length > 0) orParts.push(`${alias}.block_id = ANY(${push(scope.sections)}::int[])`);
  if (orParts.length === 0) return { sql: "FALSE", values: [] };
  return { sql: `(${orParts.join(" OR ")})`, values };
}

export const traineesRegistry = defineRegistry({
  name: "trainees",
  resource: "trainee",
  idExpr: "tf.student_id",
  select: `
    tf.student_id, tf.name, tf.email, tf.campus_id, tf.college_id, tf.program_id,
    tf.year_level, tf.block_id, tf.term_id, tf.academic_year, tf.semester,
    tf.company_id, tf.branch_id, tf.department_id, tf.supervisor_id, tf.municipality,
    tf.deployment_status, tf.work_arrangement, tf.required_hours, tf.hours_rendered,
    tf.hours_remaining, tf.hours_band, tf.pace_delta_pct, tf.last_activity_at,
    tf.missing_dtr_streak, tf.weeks_without_journal, tf.docs_missing, tf.docs_pending,
    tf.docs_rejected, tf.evaluation_status, tf.evaluation_score, tf.needs_support, tf.refreshed_at
  `,
  from: "trainee_facts tf",
  scope: (scope, offset) => traineeFactsScopeSql(scope, "tf", offset),
  dimensions: {
    q: {
      expr: "tf.name",
      type: "text",
      ops: ["text"],
      textExprs: ["tf.name", "tf.email", "tf.student_id"],
      label: "Search",
    },
    student_id: { expr: "tf.student_id", type: "string", label: "Student ID" },
    name: { expr: "tf.name", type: "text", label: "Name" },
    campus_id: {
      expr: "tf.campus_id",
      type: "number",
      label: "Campus",
      optionLabelExpr: "(SELECT c.name FROM campuses c WHERE c.id = tf.campus_id)",
    },
    college_id: {
      expr: "tf.college_id",
      type: "number",
      label: "College",
      optionLabelExpr: "(SELECT COALESCE(c.short_name || ': ', '') || c.name FROM colleges c WHERE c.id = tf.college_id)",
    },
    program_id: {
      expr: "tf.program_id",
      type: "number",
      label: "Program",
      optionLabelExpr: "(SELECT p.short_code || ': ' || p.name FROM programs p WHERE p.id = tf.program_id)",
    },
    year_level: { expr: "tf.year_level", type: "number", label: "Year level" },
    block_id: {
      expr: "tf.block_id",
      type: "number",
      label: "Block",
      // services/academics.ts BLOCK_NAME_SQL, with its term when it has one.
      optionLabelExpr:
        "(SELECT p.short_code || ' ' || b.year_level || UPPER(TRIM(b.section)) || COALESCE(' (' || t.name || ')', '') FROM blocks b JOIN programs p ON p.id = b.program_id LEFT JOIN terms t ON t.id = b.term_id WHERE b.id = tf.block_id)",
    },
    term_id: {
      expr: "tf.term_id",
      type: "number",
      label: "Term",
      optionLabelExpr: "(SELECT t.name || CASE WHEN t.is_closed THEN ' (closed)' ELSE '' END FROM terms t WHERE t.id = tf.term_id)",
    },
    academic_year: { expr: "tf.academic_year", type: "string", label: "Academic year" },
    semester: { expr: "tf.semester", type: "string", label: "Semester" },
    company_id: {
      expr: "tf.company_id",
      type: "number",
      label: "Company",
      optionLabelExpr: "(SELECT c.name FROM companies c WHERE c.id = tf.company_id)",
    },
    branch_id: { expr: "tf.branch_id", type: "number", label: "Branch" },
    department_id: { expr: "tf.department_id", type: "number", label: "Department" },
    supervisor_id: {
      expr: "tf.supervisor_id",
      type: "string",
      label: "Supervisor",
      optionLabelExpr: "(SELECT s.name FROM supervisors s WHERE s.supervisor_id = tf.supervisor_id)",
    },
    municipality: { expr: "tf.municipality", type: "string", label: "Municipality" },
    deployment_status: { expr: "tf.deployment_status", type: "string", label: "Deployment status" },
    work_arrangement: { expr: "tf.work_arrangement", type: "string", label: "Work arrangement" },
    hours_band: { expr: "tf.hours_band", type: "string", label: "Hours band" },
    hours_rendered: { expr: "tf.hours_rendered", type: "number", label: "Hours rendered" },
    hours_remaining: { expr: "tf.hours_remaining", type: "number", label: "Hours remaining" },
    pace_delta_pct: { expr: "tf.pace_delta_pct", type: "number", label: "Pace delta (%)" },
    last_activity_at: { expr: "tf.last_activity_at", type: "date", label: "Last activity" },
    missing_dtr_streak: { expr: "tf.missing_dtr_streak", type: "number", label: "Missing DTR streak" },
    weeks_without_journal: { expr: "tf.weeks_without_journal", type: "number", label: "Weeks without journal" },
    docs_missing: { expr: "tf.docs_missing", type: "number", label: "Missing documents" },
    docs_pending: { expr: "tf.docs_pending", type: "number", label: "Pending documents" },
    docs_rejected: { expr: "tf.docs_rejected", type: "number", label: "Rejected documents" },
    evaluation_status: { expr: "tf.evaluation_status", type: "string", label: "Evaluation status" },
    evaluation_score: { expr: "tf.evaluation_score", type: "number", label: "Evaluation score" },
    needs_support: { expr: "tf.needs_support", type: "boolean", label: "Needs support" },
  },
  sorts: {
    name_asc: "tf.name ASC",
    name_desc: "tf.name DESC",
    hours_desc: "tf.hours_rendered DESC",
    hours_asc: "tf.hours_rendered ASC",
    activity_desc: "tf.last_activity_at DESC NULLS LAST",
    eval_desc: "tf.evaluation_score DESC NULLS LAST",
  },
  defaultSort: "name_asc",
  asOfExpr: "MAX(tf.refreshed_at)",
});
