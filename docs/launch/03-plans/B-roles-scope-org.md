# Workstream B Implementation Plan: roles, scope, organisation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One fail-closed scope resolver used by every query; six roles with a permission matrix as data; campus, departments, deployments with history; Instructor role with role switch; supervisor and company profiles.

**Architecture:** New `backend/src/auth/` module (`scope.ts`, `permissions.ts`, `grants.ts`) replaces `services/coordinatorScope.ts` (null = everything) and wraps `services/studentScope.ts`. Placement moves to `services/placementService.ts` writing `deployments`; a trigger mirrors the open deployment into `students.company_id/supervisor_id` for read compatibility. Migrations 094–099, each with a down file.

**Tech Stack:** Express 5, Postgres 18, React 19, Playwright, `node:test`, fast-check (dev).

**Spec:** `docs/launch/02-design/B-roles-scope-org.md` (incl. §11 calls after the builder check); decisions D-04, D-08, D-12, D-21, D-22.

## Global Constraints

- Foundation plan merged first (rollback, helpers, job queue, error handler).
- Fail closed: no grant → no rows (`FALSE`), never "everything".
- Out-of-scope ids answer **404**, forbidden actions **403**.
- Old tokens without `activeRole` keep working (map to `role`).
- The admin never reads student content (`backend/src/routes/admin.ts:36-38` stays).
- Every new list endpoint is paginated (max 100) — the engine itself is C.
- Migration numbers: 094 campuses, 095 role_grants, 096 instructor_sections, 097 branches+departments, 098 deployments, 099 profiles. Each with `migrations/down/NNN_*.down.sql`.
- Test fixture: `backend/test/fixtures/org.cjs` seeds 2 campuses (LN, AL), 3 colleges, 5 programs (BSIT exists on both campuses), 4 companies with branches and departments, 3 supervisors, 1 coordinator per campus (one college-scoped), 2 instructors, 1 director, 1 admin, trainees in every deployment status.

## Review Focus

1. A coordinator holding grants on two programs must see the union, not the intersection → Task 2 test `two grants union`.
2. A trainee with `block_id` null must still be visible to their coordinator and listed as "No section" for instructors, never silently hidden from everyone → Task 6 test.
3. Transferring a trainee to a supervisor at another company must close the old deployment and open a new one in one transaction (no moment with two open deployments) → Task 8 test with concurrent requests.
4. A deactivated grant (revoked_at set) must take effect on the next request, not at token expiry → Task 2 test.
5. A student signing up with program text "BSIT" on campus AL must link to AL's BSIT, not LN's → Task 1 test.

---

### Task 1: Campus as a dimension (094)

**Files:**
- Create: `backend/migrations/094_campuses.sql`, `backend/migrations/down/094_campuses.down.sql`, `backend/test/org.test.cjs`, `backend/test/fixtures/org.cjs`
- Modify: `backend/src/routes/institution.ts` (campus list read), sign-up/import paths that pass program text (`server.ts` student create ~6595, `extensions.ts:883` import) to pass `campus_id`

**Interfaces:**
- Produces: tables `campuses(id, code UNIQUE, name, is_active, onboarded_at)`, `company_campuses(company_id, campus_id)`; columns `colleges.campus_id NOT NULL`, `students.campus_id NOT NULL`; unique `(campus_id, short_code)` on programs via `programs.campus_id` (denormalised from college, kept by trigger); rewritten `link_program_from_text` matching `(campus_id, short_code)`. Backfill: one campus `LN` "Lingayen Campus" from `institution_profile`.

- [ ] **Step 1: Failing tests** in `org.test.cjs`: `every college and student has a campus after migrate` (count where campus_id is null = 0); `the same program code may exist on two campuses` (insert BSIT for AL succeeds); `program text links within the student's campus` (create student on AL with program "BSIT" → `program_id` = AL's BSIT).
- [ ] **Step 2:** Run `node --test test/org.test.cjs` → FAIL.
- [ ] **Step 3:** Write 094 and its down file; update the create/import paths.
- [ ] **Step 4:** Run org tests + full API suite + `npm run db:rollback -- --to 093 && npm run db:migrate` → PASS.
- [ ] **Step 5:** Commit `Campus is a first-class dimension`.

### Task 2: Role grants and the fail-closed scope resolver (095)

**Files:**
- Create: `backend/migrations/095_role_grants.sql` (+down), `backend/src/auth/grants.ts`, `backend/src/auth/scope.ts`, `backend/test/scope.test.cjs`
- Modify: `backend/src/server.ts:1076-1094` (auth type gains `activeRole`, `accountKind`), `requireCoordinator` / `requireRole` / `requireStaff` (`server.ts:1122-1331`) to load scope via `resolveScope`; `services/coordinatorScope.ts` becomes a thin re-export of `auth/scope.ts` then is deleted in Task 5; `services/studentScope.ts` reads scope from the resolver

**Interfaces:**
- Produces:
  - `type Grant = { role: 'instructor'|'coordinator'|'director'|'admin'; scopeKind: 'system'|'campus'|'college'|'program'|'section'; scopeId: number|null }`
  - `loadGrants(pool, accountKind: 'faculty'|'director'|'admin', accountId: string): Promise<Grant[]>` (active only: `revoked_at IS NULL`)
  - `type Scope = { kind: 'student'; studentId } | { kind: 'supervisor'; supervisorId } | { kind: 'grants'; role: Grant['role']; campuses: number[]; colleges: number[]; programs: number[]; sections: number[]; system: boolean } | { kind: 'none' }`
  - `resolveScope(pool, auth): Promise<Scope>`; `currentScope(): Scope` (AsyncLocalStorage, throws `ScopeMissingError` when unset under `NODE_ENV=test`, returns `{kind:'none'}` + logs otherwise)
  - `traineeScopeSql(scope: Scope, alias: string, paramOffset: number): { sql: string; values: unknown[] }` → never empty; `{kind:'none'}` → `FALSE`
  - `assertTraineeInScope(pool, scope, studentId): Promise<void>` → throws `NotFound` (404)
  - Backfill rules exactly as design §4 (coordinators without scope rows get a `campus` grant on LN).

- [ ] **Step 1: Failing tests** in `scope.test.cjs`, table-driven over the org fixture: `no grant sees nothing`, `program grant sees that program only`, `college grant sees its programs`, `campus grant sees its campus only` (LN coordinator never sees AL trainees), `two grants union`, `director system grant sees both campuses`, `revoked grant stops at the next request`, `old token without activeRole still works`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement migration, `grants.ts`, `scope.ts`; wire middleware.
- [ ] **Step 4:** Run scope tests + full API suite (the existing coordinator-scope tests must still pass unchanged) → PASS.
- [ ] **Step 5:** Commit `One fail-closed scope resolver from role grants`.

### Task 3: Permission matrix as data + generated tests

**Files:**
- Create: `backend/src/auth/permissions.ts`, `backend/test/permissions.test.cjs`, `docs/launch/02-design/permission-matrix.md` (generated)
- Modify: `backend/package.json` (dev dep `fast-check`; script `docs:permissions` that writes the markdown from `permissions.ts`)

**Interfaces:**
- Produces: `type Resource = 'trainee'|'attendance'|'journal'|'evaluation'|'deployment'|'company'|'supervisorProfile'|'announcement'|'template'|'audit'|'account'`; `type Action = 'read'|'create'|'update'|'approve'|'send'|'sign'|'verify'|'acknowledge'`; `RULES: readonly Rule[]` exactly the table in design §5; `can(role, resource, action): RuleScope | 'none'`; `ROUTE_PERMISSIONS: Record<"METHOD /path", {resource, action}>` covering every route (enforced by Task 5).
- [ ] **Step 1: Failing test** `every matrix cell is enforced`: for each `(role, resource, action)` in `RULES` and each `'none'` cell, pick the representative route from `ROUTE_PERMISSIONS`, sign in as the fixture user for that role, and assert 2xx-with-in-scope-rows, 403 for `none`, 404 for an out-of-scope id.
- [ ] **Step 2:** Run → FAIL (module missing).
- [ ] **Step 3:** Implement `permissions.ts`; a `requirePermission(resource, action)` middleware used by new routes from here on.
- [ ] **Step 4:** Run → the cells that still fail are the real gaps for Task 4. Put exactly those in `KNOWN_GAPS` at the top of the test file; the test asserts that the set of failing cells **equals** `KNOWN_GAPS` (so a new gap or a silently fixed one both fail). Task 4 must leave `KNOWN_GAPS` empty.
- [ ] **Step 5:** Commit `Permission matrix as data, one test per cell`.

### Task 4: Close the confirmed scope holes

**Files:**
- Modify: `backend/src/routes/extensions.ts:1426-1447` (reassign: only in-scope interns move; 404 if the supervisor has none in scope), `server.ts:6852-6868` (supervisors list), `extensions.ts:1327` (companies), `extensions.ts:1847` (company-records), `routes/htes.ts:96-291` (MOA, status, screenings: company must be linked to the caller's campus), `routes/messages.ts:98-106` (`refusal`: a coordinator may write only to people in scope; `recipient` lookup 404 otherwise), `extensions.ts:1245-1279` (announcements: recipients ANDed with scope until C replaces the builder)
- Test: `backend/test/idor.test.cjs`

- [ ] **Step 1: Failing tests** one per hole: `reassign moves only in-scope interns`, `supervisors list is scoped`, `companies and company-records are scoped to campus`, `HTE MOA/status/screening refuse other campus companies with 404`, `coordinator cannot look up or message an out-of-scope student`, `announcement recipients never leave scope`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Fix each route with `traineeScopeSql` / `assertTraineeInScope` / a `companyScopeSql(scope, alias, offset)` added to `scope.ts`.
- [ ] **Step 4:** Empty `KNOWN_GAPS`; run IDOR + permission tests + full suite → PASS.
- [ ] **Step 5:** Commit `Coordinator scope holds on supervisors, companies, messages and announcements`.

### Task 5: Scope lint in CI

**Files:**
- Create: `backend/src/scripts/check-scope.ts`, `backend/scope-allowlist.json`
- Modify: `backend/package.json` (`check:scope`), `.github/workflows/ci.yml`; delete `services/coordinatorScope.ts`

**Interfaces:**
- `check:scope` fails when a route handler file contains SQL reading `students`, `deployments`, `attendance`, `journals`, `daily_reports`, `documents` without `traineeScopeSql(`, `assertTraineeInScope(` or a `// scope: <reason>` comment on the route, or when a route is missing from `ROUTE_PERMISSIONS`. Pre-existing violations go in `scope-allowlist.json` with a reason; the file must be empty before beta (tracked in GO-NO-GO).
- [ ] **Step 1:** Write a fixture route file under `test/fixtures/scope-lint/` with one violating route; test `check-scope flags an unscoped student query` → FAIL.
- [ ] **Step 2:** Implement → PASS; run on the real tree; fill the allowlist.
- [ ] **Step 3:** Commit `CI refuses unscoped student queries`.

### Task 6: Instructor role and role switch (096)

**Files:**
- Create: `backend/migrations/096_instructor_sections.sql` (+down), `backend/src/routes/roles.ts`, `my-pwa/src/components/RoleSwitcher.tsx`, `my-pwa/src/pages/instructor/` (`InstructorLayout.tsx`, `Home.tsx`, routes in `App.tsx`), `e2e/tests/instructor.spec.ts`
- Modify: `my-pwa/src/lib/api.ts` (token per account, `activeRole`), coordinator Accounts page (create instructor, assign sections)

**Interfaces:**
- Backend: `GET /api/me/roles` → `{grants: Grant[], active: role}`; `POST /api/me/active-role {role}` → `{token}` (403 without grant; audited `role_switch`); `POST /api/coordinator/instructors {name, email, sections: [{block_id, term_id, subject_code?}]}` (coordinator, sections must be in grant; creates a `coordinators` row with only an `instructor` grant and emails a one-time password via the job queue); `PUT /api/coordinator/instructors/:id/sections`; `DELETE /api/director/grants/:id` (Director revokes any grant).
- Instructor scope = `sections` from `instructor_sections` for the active term.
- Frontend: RoleSwitcher shown in the account menu when `grants.length > 1`; Instructor home lists My sections, Needs follow-up count, Pending my review, Trainees in my program without a section.
- [ ] **Step 1: Failing tests** (API) `coordinator creates an instructor only inside its grant`, `instructor sees only their sections`, `a coordinator-instructor switches role and scope changes`, `switching to a role without a grant is refused`, `director revokes a grant and the next request is refused`; (E2E) `an instructor signs in and sees their sections` (phone viewport, axe via shared `expectAccessible`).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement backend, then UI (load `frontend-design` skill for the Instructor home; PSU palette per memory).
- [ ] **Step 4:** Run API + E2E (`CI=1`) → PASS.
- [ ] **Step 5:** Commit `Subject Instructors: sections, scope and a role switch`.

### Task 7: Branches and departments (097)

**Files:**
- Create: `backend/migrations/097_branches_departments.sql` (+down), `backend/src/routes/departments.ts`, `my-pwa/src/pages/coordinator/CompanyDepartments.tsx`
- Modify: supervisor profile save (`department_id`), Companies record page

**Interfaces:**
- Tables per design §4; `supervisors.department` renamed `legacy_department` (kept, read-only); backfill creates one department per distinct `(company_id, legacy_department)` plus "Unassigned" per company.
- API: `GET/POST/PUT /api/coordinator/companies/:id/departments`, `GET/POST /api/coordinator/companies/:id/branches` (campus-scoped via `companyScopeSql`).
- [ ] **Step 1: Failing tests** `backfill turns free-text departments into rows`, `department names are unique per company and branch`, `a supervisor can be placed in a department of their own company only`.
- [ ] **Step 2–4:** Implement, run, PASS.
- [ ] **Step 5:** Commit `Companies have branches and departments`.

### Task 8: Deployments with history (098)

**Files:**
- Create: `backend/migrations/098_deployments.sql` (+down), `backend/src/services/placementService.ts`, `backend/test/deployments.test.cjs`
- Modify: the six direct writers: `server.ts:6595`, `server.ts:6706`, `extensions.ts:1443`, `routes/companyChoices.ts:270`, `extensions.ts:2011`, `services/placement.ts` `withPlacement` (moves into `placementService`); clearance/completion routes write status transitions; `check-scope.ts` gains a rule: `UPDATE students SET (company_id|supervisor_id)` outside `placementService.ts` fails CI

**Interfaces:**
- Produces: `placeTrainee(client, {studentId, companyId, branchId?, departmentId?, supervisorId?, startDate, requiredHours, workArrangement, roleTask?, actor}): Promise<Deployment>` (closes any open deployment first; "Unassigned" department when none given); `transferTrainee(client, {studentId, to: {...}, reason, actor})`; `changeSupervisor(client, {deploymentId, supervisorId, reason, actor})` (writes `deployment_supervisors`); `setDeploymentStatus(client, {deploymentId, status, reason?, actor})` with allowed transitions `seeking→deployed→(on_leave↔deployed)→completed|dropped|terminated`, `deployed` requires a non-"Unassigned" department (PR-042); capacity: company `slots` always, department `slots` when set (`PlacementError` codes gain `NO_DEPARTMENT_SLOTS`).
- [ ] **Step 1: Failing tests** `one open deployment per student (concurrent transfers)`, `transfer writes history and closes the old deployment`, `deployed needs a real department`, `department slots are enforced when set`, `students.company_id mirrors the open deployment`, `backfill gives every placed student one deployment`, `no route writes students.company_id directly` (runs `check:scope`).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Migration + service; rewrite the six writers one at a time, running the full suite after each.
- [ ] **Step 4:** Full suite + E2E journeys (placement, clearance, completion) → PASS.
- [ ] **Step 5:** Commit `Deployments are the record of placement, with history`.

### Task 9: Supervisor and company profiles (099)

**Files:**
- Create: `backend/migrations/099_profiles.sql` (+down), `backend/src/services/profileCompleteness.ts`, `my-pwa/src/components/ProfileCompleteness.tsx`
- Modify: supervisor Profile page, coordinator supervisor record (Verify / Suspend), company record (accreditation, municipality, allowances, safety notes), FM-13 sign and DTR certify routes (block when position/e-signature/`can_sign` missing; suspended supervisors approve nothing)

**Interfaces:**
- `completeness(supervisor): { percent: number; missing: Array<{field, blocks: string[]}> }` with the classes in design §8 (PRC licence as optional free text; education and years-in-position **not** added, per design recommendation).
- [ ] **Step 1: Failing tests** `signing FM-13 needs position and can_sign`, `a suspended supervisor cannot certify a DTR`, `completeness lists exactly the missing required and verified fields`, `coordinator verifies a supervisor in scope only`.
- [ ] **Step 2–4:** Implement (frontend-design for the meter and banner), run API + E2E → PASS.
- [ ] **Step 5:** Commit `Supervisor profile completeness and verification`.

### Task 10: Role homes (B3) and verification

- [ ] Each role's landing shows actionable items first (Instructor home from Task 6; Coordinator, Supervisor, Trainee homes get the new deployment/department facts; Director home shows grants to approve). E2E `each role lands on its home` (5 roles + instructor), axe clean.
- [ ] Fresh DB, UTC: full API suite, `check:scope` with an **empty** allowlist or each remaining entry justified, permission + IDOR suites 100%, rollback 093↔099 round-trip, Playwright `CI=1`. Evidence to `docs/launch/evidence/B/`. Request code review (`superpowers:requesting-code-review`). Update audit F-05–F-10, F-32 status.
