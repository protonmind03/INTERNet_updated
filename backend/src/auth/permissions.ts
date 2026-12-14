import type { RequestHandler } from "express";
import { Forbidden } from "../services/httpError";

/*
|--------------------------------------------------------------------------
| WHO MAY DO WHAT, AS DATA (Plan B Task 3, design B §5)
|--------------------------------------------------------------------------
|
| RULES is the permission matrix: one row per (role, resource, action) a
| role may do, with the scope it may do it in. Anything not in RULES is
| 'none'. The scope says which records (auth/scope.ts works them out):
|
|   own         the person's own record (a trainee's, a supervisor's)
|   supervised  the trainees a supervisor supervises
|   section     the sections an Instructor teaches in an open term (Task 6)
|   grant       the coordinator's live role grants
|   system      everything (a system grant), or, for form templates, the
|               published library everyone reads
|
| Words of the design table that are not actions here, and the action each
| one is: "note" a journal = update; "review" a journal = approve;
| "override" attendance = update; "transfer" a deployment = update;
| "upload/draft" a template = create/update, "publish after approval" =
| update; "all account ops" = read/create/update; "account ops only" on a
| supervisor profile = the account rows, not the profile.
|
| The shared records (the one FM-13 form; a requirement asked of every
| program) are changed by staff covering every campus: the Director (a
| system grant) or a system-scope coordinator; an office coordinator only
| while neither is active (auth/scope.ts sharedRecordsScope). The
| "requirement" rows are an addition to the design table: the OJT
| requirements (ojt_requirements) and their deliverable settings.
|
| Additions to the design table (ruled, Plan B Task 3): reads implied by
| writes (a role that writes a record reads it in the same scope); direct
| messages a trainee or supervisor writes to their own supervisor, interns
| or coordinator (announcement.send: own for a trainee, supervised for a
| supervisor); a supervisor reading what is addressed to them
| (announcement.read, own); suspending or restoring a supervisor (PATCH
| /api/coordinator/supervisors/:supervisorId/status) is supervisorProfile.verify.
| Each such row says so in `note`.
|
| ROUTE_PERMISSIONS names the cell each route serves, "METHOD /path" as
| Express registers it. A route shared by roles that mean different cells
| by it says so per role (byRole). It names a representative route for
| every cell and the routes Plan B adds; Task 5's check requires every
| route to be here or in scope-allowlist.json with a reason.
|
| docs/launch/02-design/permission-matrix.md is written from this file
| (npm run docs:permissions).
|
*/

export const ROLES = ["student", "supervisor", "instructor", "coordinator", "director", "admin"] as const;
export type Role = (typeof ROLES)[number];

export const RESOURCES = [
  "trainee",
  "attendance",
  "journal",
  "evaluation",
  "deployment",
  "company",
  "supervisorProfile",
  "announcement",
  "template",
  "requirement",
  "audit",
  "account",
] as const;
export type Resource = (typeof RESOURCES)[number];

export const ACTIONS = ["read", "create", "update", "approve", "send", "sign", "verify", "acknowledge"] as const;
export type Action = (typeof ACTIONS)[number];

export type RuleScope = "own" | "supervised" | "section" | "grant" | "system";
export type Rule = { role: Role; resource: Resource; action: Action; scope: RuleScope | "none"; note?: string };

const WRITES_IMPLY_READ = "addition: implied, a role that writes it reads it in the same scope";

export const RULES: readonly Rule[] = Object.freeze([
  // trainee profile
  { role: "student", resource: "trainee", action: "read", scope: "own" },
  { role: "student", resource: "trainee", action: "update", scope: "own" },
  { role: "supervisor", resource: "trainee", action: "read", scope: "supervised" },
  { role: "instructor", resource: "trainee", action: "read", scope: "section" },
  { role: "coordinator", resource: "trainee", action: "read", scope: "grant" },
  { role: "coordinator", resource: "trainee", action: "update", scope: "grant" },
  { role: "director", resource: "trainee", action: "read", scope: "system" },

  // attendance / DTR
  { role: "student", resource: "attendance", action: "create", scope: "own" },
  { role: "student", resource: "attendance", action: "read", scope: "own" },
  { role: "supervisor", resource: "attendance", action: "read", scope: "supervised" },
  { role: "supervisor", resource: "attendance", action: "approve", scope: "supervised" },
  { role: "instructor", resource: "attendance", action: "read", scope: "section" },
  { role: "coordinator", resource: "attendance", action: "read", scope: "grant" },
  { role: "coordinator", resource: "attendance", action: "update", scope: "grant", note: "override" },
  { role: "director", resource: "attendance", action: "read", scope: "system" },

  // journals, weekly reports
  { role: "student", resource: "journal", action: "create", scope: "own" },
  { role: "student", resource: "journal", action: "read", scope: "own" },
  { role: "supervisor", resource: "journal", action: "read", scope: "supervised" },
  { role: "supervisor", resource: "journal", action: "update", scope: "supervised", note: "note" },
  { role: "instructor", resource: "journal", action: "read", scope: "section" },
  { role: "instructor", resource: "journal", action: "approve", scope: "section", note: "review" },
  { role: "coordinator", resource: "journal", action: "read", scope: "grant" },
  { role: "director", resource: "journal", action: "read", scope: "system" },

  // evaluation (FM-13)
  { role: "student", resource: "evaluation", action: "read", scope: "own" },
  { role: "student", resource: "evaluation", action: "create", scope: "own", note: "addition: a trainee's feedback on their own placement (POST /api/evaluations), one a day" },
  { role: "supervisor", resource: "evaluation", action: "create", scope: "supervised" },
  { role: "supervisor", resource: "evaluation", action: "sign", scope: "supervised", note: "needs can_sign and position" },
  { role: "supervisor", resource: "evaluation", action: "read", scope: "supervised", note: WRITES_IMPLY_READ },
  { role: "instructor", resource: "evaluation", action: "read", scope: "section" },
  { role: "coordinator", resource: "evaluation", action: "read", scope: "grant" },
  { role: "coordinator", resource: "evaluation", action: "create", scope: "grant", note: "addition: a teacher's rating of a trainee in the grant (POST /api/evaluations)" },
  { role: "coordinator", resource: "evaluation", action: "update", scope: "system", note: "addition: revising the one FM-13 form every campus uses (PUT /api/coordinator/evaluation-form); enforced: only a coordinator holding a system grant, a campus coordinator is refused 403" },
  { role: "director", resource: "evaluation", action: "update", scope: "system", note: "addition: revising the one FM-13 form every campus uses (the Director portal's Final evaluation form)" },
  { role: "director", resource: "evaluation", action: "read", scope: "system" },

  // deployment
  { role: "student", resource: "deployment", action: "read", scope: "own" },
  { role: "supervisor", resource: "deployment", action: "read", scope: "supervised" },
  { role: "instructor", resource: "deployment", action: "read", scope: "section" },
  { role: "coordinator", resource: "deployment", action: "create", scope: "grant" },
  { role: "coordinator", resource: "deployment", action: "update", scope: "grant", note: "update and transfer" },
  { role: "coordinator", resource: "deployment", action: "read", scope: "grant", note: WRITES_IMPLY_READ },
  { role: "director", resource: "deployment", action: "read", scope: "system" },

  // company, department
  { role: "student", resource: "company", action: "read", scope: "own", note: "own company" },
  { role: "supervisor", resource: "company", action: "read", scope: "own", note: "own company profile" },
  { role: "supervisor", resource: "company", action: "update", scope: "own", note: "own company profile" },
  { role: "instructor", resource: "company", action: "read", scope: "section", note: "companies of the section" },
  { role: "coordinator", resource: "company", action: "create", scope: "grant", note: "the grant's campus" },
  { role: "coordinator", resource: "company", action: "update", scope: "grant", note: "the grant's campus" },
  { role: "coordinator", resource: "company", action: "read", scope: "grant", note: WRITES_IMPLY_READ },
  { role: "director", resource: "company", action: "read", scope: "system" },

  // supervisor profile
  { role: "student", resource: "supervisorProfile", action: "read", scope: "own", note: "own supervisor" },
  { role: "supervisor", resource: "supervisorProfile", action: "update", scope: "own" },
  { role: "supervisor", resource: "supervisorProfile", action: "read", scope: "own", note: WRITES_IMPLY_READ },
  { role: "instructor", resource: "supervisorProfile", action: "read", scope: "section", note: "the section's supervisors" },
  { role: "coordinator", resource: "supervisorProfile", action: "read", scope: "grant" },
  { role: "coordinator", resource: "supervisorProfile", action: "verify", scope: "grant", note: "addition: includes suspending or restoring a supervisor (status PATCH)" },
  { role: "director", resource: "supervisorProfile", action: "read", scope: "system" },

  // announcement / message
  { role: "student", resource: "announcement", action: "read", scope: "own" },
  {
    role: "student",
    resource: "announcement",
    action: "send",
    scope: "own",
    note: "addition: direct messages to their own supervisor and the coordinators (routes/messages.ts)",
  },
  { role: "supervisor", resource: "announcement", action: "send", scope: "supervised", note: "includes direct messages to their interns and the coordinators (addition)" },
  { role: "supervisor", resource: "announcement", action: "read", scope: "own", note: "addition: what is addressed to them" },
  { role: "instructor", resource: "announcement", action: "send", scope: "section" },
  { role: "coordinator", resource: "announcement", action: "send", scope: "grant" },
  { role: "coordinator", resource: "announcement", action: "read", scope: "grant", note: WRITES_IMPLY_READ },
  { role: "director", resource: "announcement", action: "send", scope: "system" },
  { role: "admin", resource: "announcement", action: "send", scope: "system", note: "system notices" },

  // form template (Plan A)
  { role: "student", resource: "template", action: "read", scope: "system", note: "published" },
  { role: "supervisor", resource: "template", action: "read", scope: "system", note: "published" },
  { role: "instructor", resource: "template", action: "read", scope: "system", note: "published" },
  { role: "coordinator", resource: "template", action: "read", scope: "system", note: "published" },
  { role: "coordinator", resource: "template", action: "acknowledge", scope: "grant" },
  { role: "instructor", resource: "template", action: "acknowledge", scope: "grant", note: "design A §9: a new form version, for themself" },
  { role: "director", resource: "template", action: "approve", scope: "system", note: "D-03" },
  { role: "director", resource: "template", action: "read", scope: "system", note: WRITES_IMPLY_READ },
  { role: "admin", resource: "template", action: "create", scope: "system", note: "upload, draft" },
  { role: "admin", resource: "template", action: "update", scope: "system", note: "draft, publish after approval" },
  { role: "admin", resource: "template", action: "read", scope: "system", note: WRITES_IMPLY_READ },

  // OJT requirements (addition: not in the design table; ojt_requirements and their deliverable settings)
  {
    role: "coordinator",
    resource: "requirement",
    action: "create",
    scope: "grant",
    note: "addition: asked of the programs inside the grant (services/requirementScope.ts); every program only with a system grant, or while no system-scope account is active",
  },
  {
    role: "coordinator",
    resource: "requirement",
    action: "update",
    scope: "grant",
    note: "addition: one asked only inside the grant; one asked of every program or beyond the grant needs a system grant (403), or the office fallback while no system-scope account is active",
  },
  {
    role: "director",
    resource: "requirement",
    action: "create",
    scope: "system",
    note: "addition: the shared records' editor once a Director is active; a new requirement is asked of every program",
  },
  {
    role: "director",
    resource: "requirement",
    action: "update",
    scope: "system",
    note: "addition: edits, retires and sets the deliverable of any requirement, every program's included",
  },

  // audit log
  { role: "coordinator", resource: "audit", action: "read", scope: "grant" },
  { role: "director", resource: "audit", action: "read", scope: "system" },
  { role: "admin", resource: "audit", action: "read", scope: "system" },

  // accounts
  { role: "coordinator", resource: "account", action: "create", scope: "grant", note: "students and supervisors" },
  { role: "director", resource: "account", action: "create", scope: "system", note: "coordinators and instructors" },
  { role: "admin", resource: "account", action: "read", scope: "system", note: "all account ops" },
  { role: "admin", resource: "account", action: "create", scope: "system", note: "all account ops" },
  { role: "admin", resource: "account", action: "update", scope: "system", note: "all account ops" },
] satisfies Rule[]);

const RULE_INDEX = new Map(RULES.map((rule) => [`${rule.role} ${rule.resource} ${rule.action}`, rule.scope]));

/** The scope `role` may do `action` on `resource` in, or 'none'. */
export function can(role: string, resource: string, action: string): RuleScope | "none" {
  return RULE_INDEX.get(`${role} ${resource} ${action}`) ?? "none";
}

export type Permission = { resource: Resource; action: Action };
export type RoutePermission = Permission & { byRole?: Partial<Record<Role, Permission>> };

/*
| The routes, by the cell they serve. A representative route for every cell
| the API can reach today; Task 5 adds the rest.
*/
export const ROUTE_PERMISSIONS: Record<string, RoutePermission> = {
  // trainee profile
  "GET /api/students/:studentId/profile": { resource: "trainee", action: "read" },
  "GET /api/students/:studentId/form-prefill": { resource: "trainee", action: "read" },
  "PUT /api/students/:studentId/profile": { resource: "trainee", action: "update" },
  "GET /api/student/:studentId": { resource: "trainee", action: "read" },
  "GET /api/coordinator/students": { resource: "trainee", action: "read" },
  "GET /api/coordinator/students/:studentId/overview": { resource: "trainee", action: "read" },
  "PUT /api/coordinator/students/:studentId": { resource: "trainee", action: "update" },
  // Terms and blocks (sections): who is in them, and their schedule (Task 4 fix round 1).
  "POST /api/coordinator/terms/:id/students": { resource: "trainee", action: "update" },
  "POST /api/coordinator/terms/:id/close": { resource: "trainee", action: "update" },
  "POST /api/coordinator/blocks": { resource: "trainee", action: "update" },
  "PUT /api/coordinator/blocks/:id": { resource: "trainee", action: "update" },
  "POST /api/coordinator/blocks/:id/schedule/preview": { resource: "trainee", action: "read" },
  "PUT /api/coordinator/blocks/:id/schedule": { resource: "trainee", action: "update" },

  // The Subject Instructor's own routes (Plan B Task 6): read through their sections.
  "GET /api/instructor/home": { resource: "trainee", action: "read" },
  "GET /api/instructor/trainees": { resource: "trainee", action: "read" },
  "GET /api/instructor/trainees/:studentId": { resource: "trainee", action: "read" },
  "GET /api/instructor/trainees/:studentId/attendance": { resource: "attendance", action: "read" },
  "GET /api/instructor/trainees/:studentId/journals": { resource: "journal", action: "read" },
  "PATCH /api/instructor/journals/:id/review": { resource: "journal", action: "approve" },
  "GET /api/instructor/trainees/:studentId/evaluation": { resource: "evaluation", action: "read" },
  "GET /api/instructor/trainees/:studentId/deployment": { resource: "deployment", action: "read" },
  "GET /api/instructor/companies": { resource: "company", action: "read" },
  "GET /api/instructor/supervisors": { resource: "supervisorProfile", action: "read" },
  "POST /api/instructor/announcements": { resource: "announcement", action: "send" },

  // attendance
  "POST /api/absences": { resource: "attendance", action: "create" },
  "GET /api/attendance/:studentId": { resource: "attendance", action: "read" },
  "GET /api/time-record/:studentId/header": { resource: "attendance", action: "read" },
  "PATCH /api/attendance/:id/status": {
    resource: "attendance",
    action: "approve",
    byRole: { coordinator: { resource: "attendance", action: "update" } },
  },

  // journals, weekly reports
  "PUT /api/journals/student/:studentId/:weekStart": { resource: "journal", action: "create" },
  "GET /api/journals/student/:studentId": { resource: "journal", action: "read" },
  "GET /api/students/:studentId/daily-reports": { resource: "journal", action: "read" },
  "PATCH /api/journals/:id/review": { resource: "journal", action: "update" },

  // evaluation (FM-13)
  "GET /api/final-evaluations/:studentId": { resource: "evaluation", action: "read" },
  // Signing FM-13 needs the supervisor's can_sign, position and e-signature, and a supervisor not suspended (Task 9).
  "PUT /api/final-evaluations/:studentId": { resource: "evaluation", action: "sign" },
  "POST /api/evaluations": { resource: "evaluation", action: "create" },
  "PUT /api/coordinator/evaluation-form": { resource: "evaluation", action: "update" },

  // deployment
  "GET /api/company/:studentId": { resource: "deployment", action: "read" },
  "GET /api/supervisor/:supervisorId/interns": { resource: "deployment", action: "read" },
  "GET /api/coordinator/clearance": { resource: "deployment", action: "read" },
  "POST /api/coordinator/students/:studentId/assign-company": { resource: "deployment", action: "create" },
  "POST /api/coordinator/supervisors/:supervisorId/reassign": { resource: "deployment", action: "update" },
  "GET /api/coordinator/company-choices": { resource: "deployment", action: "read" },

  // company
  "GET /api/students/:studentId/geofence": { resource: "company", action: "read" },
  "GET /api/coordinator/companies": { resource: "company", action: "read" },
  "GET /api/coordinator/company-records": { resource: "company", action: "read" },
  "GET /api/coordinator/company-records/:id/page": { resource: "company", action: "read" },
  "POST /api/coordinator/company-records": { resource: "company", action: "create" },
  "POST /api/coordinator/company-records/:id/screenings": { resource: "company", action: "update" },
  "GET /api/coordinator/company-records/:id/moa/history": { resource: "company", action: "read" },
  "GET /api/coordinator/company-records/:id/moa/history/:versionId": { resource: "company", action: "read" },
  // Branches and departments of a company (Plan B Task 7).
  "GET /api/coordinator/companies/:id/departments": { resource: "company", action: "read" },
  "POST /api/coordinator/companies/:id/departments": { resource: "company", action: "update" },
  "PUT /api/coordinator/companies/:id/departments/:departmentId": { resource: "company", action: "update" },
  "GET /api/coordinator/companies/:id/branches": { resource: "company", action: "read" },
  "POST /api/coordinator/companies/:id/branches": { resource: "company", action: "update" },
  // Site visits and the monitoring plan: about a company (Task 4 fix round 1).
  "GET /api/coordinator/site-visits": { resource: "company", action: "read" },
  "POST /api/coordinator/site-visits": { resource: "company", action: "update" },
  "PUT /api/coordinator/site-visits/:id": { resource: "company", action: "update" },
  "DELETE /api/coordinator/site-visits/:id": { resource: "company", action: "update" },
  "GET /api/coordinator/monitoring-plan": { resource: "company", action: "read" },
  "POST /api/coordinator/monitoring-plan": { resource: "company", action: "update" },
  "PUT /api/coordinator/monitoring-plan/:id": { resource: "company", action: "update" },
  "POST /api/coordinator/monitoring-plan/:id/done": { resource: "company", action: "update" },
  // Deciding an agency a trainee suggested (approving one makes the company).
  "PUT /api/coordinator/company-requests/:id/decision": { resource: "company", action: "create" },

  // supervisor profile
  "GET /api/supervisors/:supervisorId/profile": { resource: "supervisorProfile", action: "read" },
  "PUT /api/supervisors/:supervisorId/profile": { resource: "supervisorProfile", action: "update" },
  "GET /api/coordinator/supervisors": { resource: "supervisorProfile", action: "read" },
  "GET /api/coordinator/supervisors/:supervisorId/page": { resource: "supervisorProfile", action: "read" },
  // Suspending or restoring a supervisor (verification status, design B §8).
  "PATCH /api/coordinator/supervisors/:supervisorId/status": { resource: "supervisorProfile", action: "verify" },
  // The coordinator's side of the profile (Task 9): signing authority, valid ID seen, orientation, MOA reference; verify, suspend, restore.
  "PATCH /api/coordinator/supervisors/:supervisorId/verification": { resource: "supervisorProfile", action: "verify" },
  // The supervisor's own e-signature specimen.
  "PUT /api/supervisors/:supervisorId/signature": { resource: "supervisorProfile", action: "update" },
  // A supervisor's (or a trainee's) contact details; editing them is part of
  // verifying the profile. Scoped by the person named (auth/scope.ts PERSON_ROUTES).
  "GET /api/coordinator/people/:role/:id/details": { resource: "supervisorProfile", action: "read" },
  "PUT /api/coordinator/people/:role/:id/details": { resource: "supervisorProfile", action: "verify" },
  // The To line of a message: a trainee looks up their supervisor; a
  // supervisor or coordinator looks up a trainee.
  "GET /api/messages/recipient/:role/:id": {
    resource: "supervisorProfile",
    action: "read",
    byRole: {
      supervisor: { resource: "trainee", action: "read" },
      coordinator: { resource: "trainee", action: "read" },
    },
  },

  // announcement / message
  "GET /api/announcements": { resource: "announcement", action: "read" },
  "POST /api/messages": { resource: "announcement", action: "send" },
  "GET /api/messages/recipients/options": { resource: "announcement", action: "read" },
  "POST /api/messages/group/preview": { resource: "announcement", action: "send" },
  "POST /api/messages/group/send": { resource: "announcement", action: "send" },
  "GET /api/messages/batches": { resource: "announcement", action: "read" },
  "GET /api/coordinator/announcements": { resource: "announcement", action: "read" },
  "POST /api/coordinator/announcements": { resource: "announcement", action: "send" },
  "PUT /api/admin/notice": { resource: "announcement", action: "send" },

  // OJT requirements: the coordinator inside the grant; the Director over every program (the shared records).
  "POST /api/coordinator/requirements": { resource: "requirement", action: "create" },
  "PUT /api/coordinator/requirements/:id": { resource: "requirement", action: "update" },
  "PUT /api/coordinator/requirements/:id/deliverable": { resource: "requirement", action: "update" },

  // form templates (Plan A Task 4, design A §9; routes/templates.ts). The route gates name the
  // roles; templates/lifecycle.ts holds the rest (D-03: the administrator approves only while no
  // Director is active, never their own upload, so for the administrator these are "update").
  "GET /api/templates": { resource: "template", action: "read" },
  "GET /api/templates/:code/versions": { resource: "template", action: "read" },
  "POST /api/templates/:code/versions": { resource: "template", action: "create" },
  "POST /api/templates/:code/versions/:v/edit": { resource: "template", action: "create" },
  "GET /api/templates/:code/versions/:v/diff": { resource: "template", action: "read" },
  "GET /api/templates/:code/versions/:v/preview": { resource: "template", action: "read" },
  "POST /api/templates/:code/versions/:v/submit": { resource: "template", action: "update" },
  "POST /api/templates/:code/versions/:v/approve": { resource: "template", action: "approve", byRole: { admin: { resource: "template", action: "update" } } },
  "POST /api/templates/:code/versions/:v/reject": { resource: "template", action: "approve", byRole: { admin: { resource: "template", action: "update" } } },
  "POST /api/templates/:code/versions/:v/schedule": { resource: "template", action: "approve", byRole: { admin: { resource: "template", action: "update" } } },
  "POST /api/templates/:code/versions/:v/rollback": { resource: "template", action: "approve", byRole: { admin: { resource: "template", action: "update" } } },
  "GET /api/templates/:code/versions/:v/file": { resource: "template", action: "read" },
  // Task 7: the version in force to fill; and the log of a trainee's own form filled from it
  // (form_outputs: what they read and printed, no change to any template).
  "GET /api/templates/:code/published": { resource: "template", action: "read" },
  "POST /api/templates/:code/versions/:v/outputs": { resource: "template", action: "read" },
  // Task 8: a trainee's own filled form made into a PDF on the server (templates/pdf.ts):
  // it reads a published template and writes only the trainee's own render (supervisors and coordinators: FM-AA-INT-13 of a trainee in their scope).
  "POST /api/forms/render": { resource: "template", action: "read" },
  "GET /api/forms/render/:id": { resource: "template", action: "read" },
  "GET /api/forms/render/:id/file": { resource: "template", action: "read" },
  // Task 5: backup, retention, restore (templates/retention.ts); the IT Administrator only.
  "POST /api/templates/:code/versions/:v/restore": { resource: "template", action: "create" },
  // Admin-only reads: mapped to the admin's cell, not the library read everyone has (review M7).
  "GET /api/templates/backups": { resource: "template", action: "update" },
  "GET /api/templates/settings": { resource: "template", action: "update" },
  // Task 9: the purge dry run on the Form backups screen.
  "GET /api/templates/purge-preview": { resource: "template", action: "update" },
  "PUT /api/templates/settings": { resource: "template", action: "update" },
  "PUT /api/templates/:code/settings": { resource: "template", action: "update" },
  // Task 6: notices and acknowledgements (templates/notify.ts). A faculty member acknowledges
  // for themself; the IT Administrator and the Director read who has not.
  "POST /api/templates/:code/versions/:v/acknowledge": { resource: "template", action: "acknowledge" },
  "GET /api/templates/notices": { resource: "template", action: "acknowledge" },
  "GET /api/templates/:code/versions/:v/acknowledgements": { resource: "template", action: "read" },

  // audit log
  "GET /api/coordinator/audit": { resource: "audit", action: "read" },
  "GET /api/admin/audit/verify": { resource: "audit", action: "read" },

  // accounts
  "POST /api/coordinator/students": { resource: "account", action: "create" },
  "POST /api/coordinator/supervisors": { resource: "account", action: "create" },
  // A temporary password for a trainee or supervisor in the grant: new sign-in credentials.
  "POST /api/coordinator/:kind/:id/reset-password": { resource: "account", action: "create" },
  // Instructor accounts and their sections: a coordinator makes them inside their own grant; the
  // Director sees every grant and revokes any (Plan B Task 6, D-22). The admin assigns no role.
  "GET /api/coordinator/instructors/choices": { resource: "account", action: "create" },
  "GET /api/coordinator/instructors": { resource: "account", action: "create" },
  "POST /api/coordinator/instructors": { resource: "account", action: "create" },
  "PUT /api/coordinator/instructors/:id/sections": { resource: "account", action: "create" },
  "GET /api/director/grants": { resource: "account", action: "create" },
  "DELETE /api/director/grants/:id": { resource: "account", action: "create" },
  "GET /api/admin/accounts": { resource: "account", action: "read" },
  "POST /api/admin/accounts": { resource: "account", action: "create" },
  "POST /api/admin/accounts/:role/:id": { resource: "account", action: "update" },
  "GET /api/admin/flags": { resource: "account", action: "read" },
  "PUT /api/admin/flags/:key": { resource: "account", action: "update" },
  "GET /api/admin/security": { resource: "account", action: "read" },
  "PUT /api/admin/security": { resource: "account", action: "update" },
  "DELETE /api/admin/accounts/:kind/:id/sessions/:sid": { resource: "account", action: "update" },
  "POST /api/auth/mfa": { resource: "account", action: "read" },
  "GET /api/me/mfa": { resource: "account", action: "read" },
  "POST /api/me/mfa/enrol": { resource: "account", action: "update" },
  "POST /api/me/mfa/confirm": { resource: "account", action: "update" },
  "GET /api/me/sessions": { resource: "account", action: "read" },
  "DELETE /api/me/sessions/:id": { resource: "account", action: "update" },
  "POST /api/view-as": { resource: "trainee", action: "read" },
  "POST /api/view-as/end": { resource: "trainee", action: "read" },
  "GET /api/admin/errors": { resource: "audit", action: "read" },
  "POST /api/problem-reports": { resource: "audit", action: "read" },
  "GET /api/imports": { resource: "account", action: "create" },
  "GET /api/imports/:id": { resource: "account", action: "create" },
  "POST /api/imports": { resource: "account", action: "create" },
  "POST /api/imports/:id/commit": { resource: "account", action: "create" },
  "POST /api/imports/:id/undo": { resource: "account", action: "create" },
  "POST /api/admin/backups/restore-test": { resource: "audit", action: "read" },
  "GET /api/admin/settings": { resource: "account", action: "read" },
  "PUT /api/admin/settings/:key": { resource: "account", action: "update" },
  "POST /api/admin/campuses/onboard": { resource: "account", action: "create" },
  "GET /api/admin/privacy/requests": { resource: "audit", action: "read" },
  "POST /api/admin/privacy/requests": { resource: "audit", action: "read" },
  "POST /api/admin/privacy/requests/:id/export": { resource: "audit", action: "read" },
  "POST /api/admin/privacy/requests/:id/delete": { resource: "account", action: "update" },
  "POST /api/feedback": { resource: "audit", action: "read" },
  "GET /api/admin/feedback": { resource: "audit", action: "read" },
  "PATCH /api/admin/feedback/:id": { resource: "audit", action: "read" },
  "GET /api/whats-new": { resource: "template", action: "read" },
  "GET /api/q/:registry": { resource: "trainee", action: "read" },
  "GET /api/q/:registry/count": { resource: "trainee", action: "read" },
  "GET /api/q/:registry/options": { resource: "trainee", action: "read" },
  "POST /api/q/:registry/export": { resource: "trainee", action: "read" },
  "GET /api/q/exports/:id/download": { resource: "trainee", action: "read" },
  "GET /api/filter-views": { resource: "trainee", action: "read" },
  "POST /api/filter-views": { resource: "trainee", action: "read" },
  "GET /api/filter-views/:id/apply": { resource: "trainee", action: "read" },
  "PUT /api/filter-views/:id": { resource: "trainee", action: "read" },
  "DELETE /api/filter-views/:id": { resource: "trainee", action: "read" },
  "GET /api/announcements/presets": { resource: "announcement", action: "read" },
  "POST /api/announcements/preview": { resource: "announcement", action: "create" },
  "POST /api/announcements": { resource: "announcement", action: "create" },
  "GET /api/announcements/:id/unread": { resource: "announcement", action: "read" },
  "POST /api/offline/daily-report": { resource: "journal", action: "create" },
  "POST /api/offline/weekly-report": { resource: "journal", action: "create" },
};

/** The cell a route serves when `role` calls it, or undefined when the route is not mapped. */
export function permissionFor(route: string, role: string): Permission | undefined {
  const entry = ROUTE_PERMISSIONS[route];
  if (!entry) return undefined;
  const own = entry.byRole?.[role as Role];
  return own ?? { resource: entry.resource, action: entry.action };
}

/** The role a signed-in request acts in: a faculty account acting as an instructor is an instructor. */
function actingRole(auth: { role?: string; activeRole?: string } | undefined): string | undefined {
  if (!auth?.role) return undefined;
  return auth.activeRole ?? auth.role;
}

/**
 * For routes from Plan B on: refuses (403) a role the matrix gives nothing
 * for this resource and action. Runs after the auth middleware; the scope
 * itself (which records) is the resolver's (auth/scope.ts).
 */
export function requirePermission(resource: Resource, action: Action): RequestHandler {
  return (req, _res, next) => {
    const role = actingRole((req as { auth?: { role?: string; activeRole?: string } }).auth);
    if (!role || can(role, resource, action) === "none") {
      return next(new Forbidden("You do not have access to that."));
    }
    return next();
  };
}

/*
| The generated page (npm run docs:permissions).
*/

const RESOURCE_NAMES: Record<Resource, string> = {
  trainee: "trainee profile",
  attendance: "attendance / DTR",
  journal: "journals, weekly reports",
  evaluation: "evaluation (FM-13)",
  deployment: "deployment",
  company: "company, department",
  supervisorProfile: "supervisor profile",
  announcement: "announcement / message",
  template: "form template",
  requirement: "OJT requirements",
  audit: "audit log",
  account: "accounts",
};

export function permissionMatrixMarkdown(): string {
  const cell = (role: Role, resource: Resource) => {
    const rules = RULES.filter((rule) => rule.role === role && rule.resource === resource);
    if (rules.length === 0) return "none";
    const byScope = new Map<string, string[]>();
    for (const rule of rules) byScope.set(rule.scope, [...(byScope.get(rule.scope) ?? []), rule.action]);
    return [...byScope].map(([scope, actions]) => `${actions.join(", ")} (${scope})`).join("; ");
  };
  const notes = RULES.filter((rule) => rule.note).map(
    (rule) => `| ${rule.role} | ${RESOURCE_NAMES[rule.resource]} | ${rule.action} | ${rule.scope} | ${rule.note} |`
  );
  const routes = Object.entries(ROUTE_PERMISSIONS).map(([route, permission]) => {
    const byRole = permission.byRole
      ? Object.entries(permission.byRole)
          .map(([role, own]) => `${role}: ${own!.resource}.${own!.action}`)
          .join("; ")
      : "";
    return `| \`${route}\` | ${permission.resource}.${permission.action} | ${byRole} |`;
  });
  return [
    "# Permission matrix (generated)",
    "",
    "Written by `npm run docs:permissions` (backend) from `backend/src/auth/permissions.ts`. Do not edit by hand.",
    "Design: `docs/launch/02-design/B-roles-scope-org.md` §5. Tests: `backend/test/permissions.test.cjs` (one per cell).",
    "",
    "Scopes: own (the person's own record), supervised (a supervisor's trainees), section (an Instructor's sections),",
    "grant (a coordinator's live role grants), system (everything; for templates, the published library). Anything not listed is none.",
    "",
    "## Matrix",
    "",
    `| Resource | ${ROLES.join(" | ")} |`,
    `|---|${ROLES.map(() => "---").join("|")}|`,
    ...RESOURCES.map((resource) => `| ${RESOURCE_NAMES[resource]} | ${ROLES.map((role) => cell(role, resource)).join(" | ")} |`),
    "",
    "## Notes on rules",
    "",
    "Additions to the design table (ruled in Plan B Task 3): reads implied by writes; direct messages from a trainee or supervisor to their own supervisor, interns or coordinator; a supervisor reads what is addressed to them; suspending or restoring a supervisor counts as supervisorProfile.verify; the OJT requirements (the Director edits those asked of every program, a shared record). Rows marked \"addition\" below.",
    "",
    "The design table's words map to actions as: note a journal = update; review a journal = approve; override attendance = update;",
    "transfer a deployment = update; upload/draft a template = create/update, publish after approval = update;",
    "all account ops = read, create, update.",
    "",
    "| Role | Resource | Action | Scope | Note |",
    "|---|---|---|---|---|",
    ...notes,
    "",
    "## Routes",
    "",
    "A representative route for every cell the API reaches today, and the routes Plan B adds.",
    "",
    "| Route | Cell | For some roles |",
    "|---|---|---|",
    ...routes,
    "",
  ].join("\n");
}
