import { traineeScopeSql } from "../../auth/scope";
import { defineRegistry } from "../registry";

export const evaluationsRegistry = defineRegistry({
  name: "evaluations",
  resource: "evaluation",
  idExpr: "fe.id",
  select: `
    fe.id, fe.student_id, s.name AS student_name, fe.supervisor_id,
    fe.supervisor_name, fe.average, fe.submitted_at
  `,
  from: "final_evaluations fe JOIN students s ON s.student_id = fe.student_id",
  scope: (scope, offset) => traineeScopeSql(scope, "s", offset),
  dimensions: {
    q: { expr: "s.name", type: "text", ops: ["text"], textExprs: ["s.name", "fe.student_id", "fe.supervisor_name"], label: "Search" },
    student_id: { expr: "fe.student_id", type: "string", label: "Student" },
    supervisor_id: { expr: "fe.supervisor_id", type: "string", label: "Supervisor" },
    average: { expr: "fe.average", type: "number", label: "Score" },
    campus_id: { expr: "s.campus_id", type: "number", label: "Campus" },
    program_id: { expr: "s.program_id", type: "number", label: "Program" },
  },
  sorts: {
    submitted_desc: "fe.submitted_at DESC",
    score_desc: "fe.average DESC",
    score_asc: "fe.average ASC",
  },
  defaultSort: "submitted_desc",
});

export const concernsRegistry = defineRegistry({
  name: "concerns",
  resource: "trainee",
  idExpr: "c.id",
  select: `
    c.id, c.student_id, s.name AS student_name, c.category, c.status, c.created_at
  `,
  from: "complaints c JOIN students s ON s.student_id = c.student_id",
  scope: (scope, offset) => traineeScopeSql(scope, "s", offset),
  dimensions: {
    q: { expr: "s.name", type: "text", ops: ["text"], textExprs: ["s.name", "c.student_id", "c.category"], label: "Search" },
    status: { expr: "c.status", type: "string", label: "Status" },
    category: { expr: "c.category", type: "string", label: "Category" },
    campus_id: { expr: "s.campus_id", type: "number", label: "Campus" },
  },
  sorts: {
    created_desc: "c.created_at DESC",
    created_asc: "c.created_at ASC",
  },
  defaultSort: "created_desc",
});

export const siteVisitsRegistry = defineRegistry({
  name: "site_visits",
  resource: "company",
  idExpr: "sv.id",
  select: `
    sv.id, sv.company_id, c.name AS company_name, sv.student_id, sv.visit_date, sv.created_at
  `,
  from: "site_visits sv LEFT JOIN companies c ON c.id = sv.company_id LEFT JOIN students s ON s.student_id = sv.student_id",
  scope: (scope, offset) => {
    if (scope.kind === "none") return { sql: "FALSE", values: [] };
    if (scope.kind === "grants" && scope.system) return { sql: "TRUE", values: [] };
    return traineeScopeSql(scope, "s", offset);
  },
  dimensions: {
    q: { expr: "c.name", type: "text", ops: ["text"], textExprs: ["c.name", "sv.student_id"], label: "Search" },
    company_id: { expr: "sv.company_id", type: "number", label: "Company" },
    visit_date: { expr: "sv.visit_date", type: "date", label: "Visit date" },
  },
  sorts: {
    visit_desc: "sv.visit_date DESC",
    visit_asc: "sv.visit_date ASC",
  },
  defaultSort: "visit_desc",
});

export const auditRegistry = defineRegistry({
  name: "audit",
  resource: "audit",
  idExpr: "al.id",
  select: `
    al.id, al.actor_role, al.actor_id, al.action, al.entity_type, al.entity_id,
    al.details, al.created_at
  `,
  from: "audit_log al",
  scope: (scope) => {
    // Only system-scoped staff or admin (handled by permission check) see full audit via this registry.
    if (scope.kind === "grants" && scope.system) return { sql: "TRUE", values: [] };
    return { sql: "FALSE", values: [] };
  },
  dimensions: {
    q: { expr: "al.action", type: "text", ops: ["text"], textExprs: ["al.action", "al.actor_id", "al.entity_id"], label: "Search" },
    actor_role: { expr: "al.actor_role", type: "string", label: "Actor role" },
    actor_id: { expr: "al.actor_id", type: "string", label: "Actor ID" },
    action: { expr: "al.action", type: "string", label: "Action" },
    entity_type: { expr: "al.entity_type", type: "string", label: "Entity type" },
    created_at: { expr: "al.created_at::date", type: "date", label: "Date" },
  },
  sorts: {
    created_desc: "al.created_at DESC",
    created_asc: "al.created_at ASC",
  },
  defaultSort: "created_desc",
});
