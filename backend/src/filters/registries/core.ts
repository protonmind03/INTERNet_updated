import { supervisorScopeSql, traineeScopeSql } from "../../auth/scope";
import { defineRegistry } from "../registry";

export const supervisorsRegistry = defineRegistry({
  name: "supervisors",
  resource: "supervisorProfile",
  idExpr: "sup.supervisor_id",
  select: `
    sup.supervisor_id, sup.name, sup.email, sup.company, sup.company_id,
    sup.department_id, sup.job_title, sup.verification_status, sup.is_active
  `,
  from: "supervisors sup",
  scope: (scope, offset) => supervisorScopeSql(scope, "sup", offset),
  dimensions: {
    q: { expr: "sup.name", type: "text", ops: ["text"], textExprs: ["sup.name", "sup.email", "sup.supervisor_id"], label: "Search" },
    company_id: { expr: "sup.company_id", type: "number", label: "Company" },
    department_id: { expr: "sup.department_id", type: "number", label: "Department" },
    verification_status: { expr: "sup.verification_status", type: "string", label: "Verification status" },
    is_active: { expr: "sup.is_active", type: "boolean", label: "Active" },
    owes_evaluation: {
      expr: "(EXISTS (SELECT 1 FROM students s WHERE s.supervisor_id = sup.supervisor_id AND s.is_active = TRUE AND NOT EXISTS (SELECT 1 FROM final_evaluations fe WHERE fe.student_id = s.student_id)))",
      type: "boolean",
      label: "Owes evaluation",
    },
    profile_incomplete: {
      expr: "(sup.job_title IS NULL OR TRIM(sup.job_title) = '' OR sup.department_id IS NULL)",
      type: "boolean",
      label: "Incomplete profile",
    },
  },
  sorts: {
    name_asc: "sup.name ASC",
    name_desc: "sup.name DESC",
  },
  defaultSort: "name_asc",
});

export const companiesRegistry = defineRegistry({
  name: "companies",
  resource: "company",
  idExpr: "c.id",
  select: `
    c.id, c.name, c.address, c.municipality, c.industry, c.contact_person,
    c.moa_start, c.moa_expiry, c.slots, c.is_active
  `,
  from: "companies c",
  scope: (scope, offset) => {
    if (scope.kind === "none") return { sql: "FALSE", values: [] };
    if (scope.kind === "grants" && scope.system) return { sql: "TRUE", values: [] };
    if (scope.kind === "grants" && scope.campuses.length > 0) {
      return {
        sql: `(EXISTS (SELECT 1 FROM company_campuses cc WHERE cc.company_id = c.id AND cc.campus_id = ANY($${offset + 1}::int[])) OR NOT EXISTS (SELECT 1 FROM company_campuses cc WHERE cc.company_id = c.id))`,
        values: [scope.campuses],
      };
    }
    return { sql: "FALSE", values: [] };
  },
  dimensions: {
    q: { expr: "c.name", type: "text", ops: ["text"], textExprs: ["c.name", "c.municipality", "c.industry"], label: "Search" },
    municipality: { expr: "c.municipality", type: "string", label: "Municipality" },
    industry: { expr: "c.industry", type: "string", label: "Industry" },
    moa_expiry: { expr: "c.moa_expiry", type: "date", label: "MOA expiry" },
    is_active: { expr: "c.is_active", type: "boolean", label: "Active" },
  },
  sorts: {
    name_asc: "c.name ASC",
    name_desc: "c.name DESC",
    moa_expiry_asc: "c.moa_expiry ASC NULLS LAST",
  },
  defaultSort: "name_asc",
});

export const documentsRegistry = defineRegistry({
  name: "documents",
  resource: "document",
  idExpr: "d.id",
  select: `
    d.id, d.student_id, s.name AS student_name, d.doc_type, d.original_filename,
    d.status, d.uploaded_at
  `,
  from: "documents d JOIN students s ON s.student_id = d.student_id",
  scope: (scope, offset) => traineeScopeSql(scope, "s", offset),
  dimensions: {
    q: { expr: "s.name", type: "text", ops: ["text"], textExprs: ["s.name", "d.student_id", "d.doc_type", "d.original_filename"], label: "Search" },
    student_id: { expr: "d.student_id", type: "string", label: "Student" },
    doc_type: { expr: "d.doc_type", type: "string", label: "Document type" },
    status: { expr: "d.status", type: "string", label: "Status" },
    campus_id: { expr: "s.campus_id", type: "number", label: "Campus" },
    program_id: { expr: "s.program_id", type: "number", label: "Program" },
    uploaded_at: { expr: "d.uploaded_at::date", type: "date", label: "Uploaded date" },
  },
  sorts: {
    uploaded_desc: "d.uploaded_at DESC",
    uploaded_asc: "d.uploaded_at ASC",
    student_asc: "s.name ASC",
  },
  defaultSort: "uploaded_desc",
});

export const attendanceRegistry = defineRegistry({
  name: "attendance",
  resource: "attendance",
  idExpr: "a.id",
  select: `
    a.id, a.student_id, s.name AS student_name, a.date, a.time_in, a.time_out,
    a.hours, a.status
  `,
  from: "attendance a JOIN students s ON s.student_id = a.student_id",
  scope: (scope, offset) => traineeScopeSql(scope, "s", offset),
  dimensions: {
    q: { expr: "s.name", type: "text", ops: ["text"], textExprs: ["s.name", "a.student_id"], label: "Search" },
    student_id: { expr: "a.student_id", type: "string", label: "Student" },
    status: { expr: "a.status", type: "string", label: "Status" },
    date: { expr: "a.date", type: "date", label: "Date" },
    campus_id: { expr: "s.campus_id", type: "number", label: "Campus" },
    program_id: { expr: "s.program_id", type: "number", label: "Program" },
    company_id: { expr: "s.company_id", type: "number", label: "Company" },
  },
  sorts: {
    date_desc: "a.date DESC",
    date_asc: "a.date ASC",
    hours_desc: "a.hours DESC NULLS LAST",
  },
  defaultSort: "date_desc",
});

export const journalsRegistry = defineRegistry({
  name: "journals",
  resource: "journal",
  idExpr: "j.id",
  select: `
    j.id, j.student_id, s.name AS student_name, j.status, j.updated_at
  `,
  from: "journals j JOIN students s ON s.student_id = j.student_id",
  scope: (scope, offset) => traineeScopeSql(scope, "s", offset),
  dimensions: {
    q: { expr: "s.name", type: "text", ops: ["text"], textExprs: ["s.name", "j.student_id"], label: "Search" },
    student_id: { expr: "j.student_id", type: "string", label: "Student" },
    status: { expr: "j.status", type: "string", label: "Status" },
    campus_id: { expr: "s.campus_id", type: "number", label: "Campus" },
    program_id: { expr: "s.program_id", type: "number", label: "Program" },
    updated_at: { expr: "j.updated_at::date", type: "date", label: "Updated date" },
  },
  sorts: {
    updated_desc: "j.updated_at DESC",
    updated_asc: "j.updated_at ASC",
  },
  defaultSort: "updated_desc",
});
