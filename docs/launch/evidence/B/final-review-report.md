# Plan B final review: roles, scope, organisation (fc5709d..cbb3963)

I reviewed in four passes: (1) migrations 094-099, their down files and the migrate runner, plus `auth/` (scope.ts, grants.ts, permissions.ts) and the server.ts middleware; (2) routes and services (placementService, requirementScope, studentScope, messages, academics, instructor and instructorAccounts, roles, departments, every `notifyCoordinators` call site, the digest); (3) the frontend (RoleSwitcher, activeRole, RoleShell); (4) the tests behind the five Review Focus items, the org fixture and the ledger's race notes. I used git show and diff against the tree. I ran no tests.

### Strengths
- **The resolver fails closed, as designed.** `resolveScope` reads grants fresh on every request. `none` becomes `FALSE`, and only a written `system` grant becomes `TRUE`. The admin is always `none`. Outside a request, `currentScope()` throws in tests and returns nothing in production.
- **The scope check sits in middleware, before any handler runs** (`enterScope` → `outsideScopeAnswer`). Every `:studentId` route, plus the mapped record, company, supervisor and block routes, answers "missing" and "out of scope" with the same 404. This one check covers the ~280 routes that are still "unmapped" in the allowlist.
- **No trigger grants anything.** Grants are written by the code that makes the account, with `granted_by`, inside its transaction, and audited. The one trigger only revokes, on account delete. Backfills say what they do and why.
- **Placement is one service with one lock order (student → company → department).** The partial unique index `deployments_one_open` is the database backstop. The mirror trigger copies one way only. `check:scope` (c) forbids any other writer of `students.company`, `company_id` or `supervisor_id`.
- **The migrations are careful.** Production writes use explicit backfills, `ADD COLUMN IF NOT EXISTS` and `DO $$` guards on constraints. The runner gives each file its own transaction. Every down file drops only what its up added (checked column by column; 099 correctly leaves the pre-existing `students.privacy_consent_*` alone).
- **Old tokens keep working.** `tokenRoles` maps a token with no `activeRole` to the role it was signed for, and refuses a forged or mismatched claim. The test `old token without activeRole still works` pins both.
- **Tests probe real behaviour:** a real concurrent transfer, a revoke followed by the next request, and "missing and outside look the same" on every instructor sub-route.

### Review Focus items

1. **A coordinator with two program grants sees the union: PASS.** `scopeOfGrants` merges the ids of every live grant. `traineeScopeSql` ORs the campus, college/program and section clauses. The test is `scope.test.cjs:71` `{ name: "two grants union", who: "twoPrograms", sees: ["ab", "it"] }`.
2. **A trainee with `block_id` null is not hidden from everyone: PASS, with a small test gap.**
   - Coordinators reach the trainee through the campus, college or program clauses, none of which use `block_id`. A coordinator holding only a section grant does not see them, which is consistent with the design.
   - Instructors get a count, never names (`instructor.ts:85-90` `without_section`). This matches spec §6 L183 ("The Instructor home shows a count…"); the plan's word "listed" is looser than the spec, so I go by the spec.
   - `instructors.test.cjs:139-153` asserts the 404, the count and that no name appears.
   - Gap: no test asserts that a coordinator does see `fx.noSection` (Minor 6).
3. **A transfer closes the old deployment and opens the new one in one transaction, never two open: PASS.**
   - `placeTrainee` locks the student `FOR UPDATE`, closes the open deployment, then inserts the new one, all on the caller's transaction.
   - `deployments_one_open` refuses a second open row whatever writes it.
   - `deployments.test.cjs:126` runs two concurrent transfers. Both answer 200, exactly one row is open, all three rows are kept, and a raw second insert fails with 23505.
4. **A revoked grant takes effect on the next request: PASS.** `loadGrants` reads `revoked_at IS NULL` on every request, and there is no grant cache. `scope.test.cjs:166` revokes and then reuses the same token: 403 `ROLE_REVOKED` on the list and on the overview.
5. **"BSIT" on the second campus links to that campus's BSIT: PASS.**
   - 094's `link_program_from_text` matches `WHERE campus_id = NEW.campus_id`.
   - `org.test.cjs:45` inserts the same text on AC and on LN and gets two different program ids.
   - `org.test.cjs:66` creates a student through the API and checks it lands on the coordinator's campus and refuses an LN program id.
   - The fixture uses AC (Alaminos) where the plan wrote "AL". AL is not a campus code in `staffIds.ts`, so I read this as a naming slip in the plan, not a gap.

### Triage list

- **Concern notifications to every coordinator on every campus: NOT fully closed. Fix now** (Critical 1).
  - 1e866d1 scoped the two "New concern filed" inserts (`server.ts:5712`, `server.ts:9905`) with `coordinatorCoversStudentSql`.
  - "Reply on a concern" (`extensions.ts:2866`) still goes through `notifyCoordinators` (`server.ts:1606`). That helper sends to every live coordinator on every campus.
  - Nine more student-naming notifications use the same helper.
- **Shared-fixture race (scope.test, instructors.test): test-only. Defer, but fix soon.**
  - Cause, confirmed in code: `scope.test.cjs:166` revokes `fx.coordinators.revoke`'s grant in place. Any other file calling `buildOrgFixture()` meanwhile restores it (`org.cjs:112-151` "exactly these live grants"), so the 403 assertion races. `instructors.test` compares a live count against a second snapshot while other files add AC trainees.
  - It is not a product concurrency bug. Concurrent `grantRole` calls are made safe by the partial unique index plus `ON CONFLICT DO NOTHING`, and the product semantics (revoke stops the next request) are exactly what is being raced.
  - Fix: give the revoke test its own throwaway coordinator, and assert the instructor count relative to the test's own trainees, or inside the fixture's advisory lock.
  - CI will flake about 1 in 3 full runs until then. That is a nuisance, not a ship-blocker.
- **The admin's `/api/coordinator/academics` counts may be 0: not an issue. Defer.**
  - The route is `requireStaff`, which is `requireRole(["coordinator","director"])`, so the admin gets 403 before any count. No admin page calls it: the admin portal only calls `/api/admin/*`.
  - A Director always has a system grant: backfill 095 for existing directors, and `createStaffAccount` → `grantRole(... system ...)` for new ones. So the Director sees full counts.
  - Only a bare SQL-inserted director row would see 0. That is fail-closed and correct.
- **Production coordinator 26-LN-600 cannot edit the all-programs requirements; no Director yet: fix before production** (Important 2).
  - Backfill 095 gives 26-LN-600 an LN campus grant, assuming no `coordinator_scopes` rows. With that grant they keep students, companies, supervisors, office powers (no active Director, so `requireOffice` passes), blocks and their own requirements.
  - They lose two things: editing or deactivating the seeded all-programs requirements, and editing the FM-13 form (`extensions.ts` PUT evaluation-form → `FORM_IS_SHARED`).
  - The admin cannot do either: the admin's scope is always `none`. So after deploy nobody on production can change them.
  - This must be solved before production, either by creating the Director (`npm run director:create`, which grants system scope) or by the code fallback in Important 2.
  - Creating a Director also moves the office's decisions away from the coordinator (`DIRECTOR_MANAGES`). That is a product decision for the user, not an automatic step.
- **Migrations 094-099 on real production data: safe. Defer** (Minor 7 for the deploy window).
  - **094.** Existing rows go to LN before `SET NOT NULL`. The new per-campus unique indexes cannot conflict, because the old global ones held. `DROP INDEX` works because 037 made plain indexes, not constraints. Table rewrites and scans are tiny at production's size.
  - **095.** The backfill cannot violate the `scope_id` CHECK: `coordinator_scopes_one_level` guarantees exactly one of college or program. Every coordinator without scope rows gets an LN campus grant, every director and admin a system grant.
  - **096.** Additive.
  - **097.**
    - The `RENAME` is safe under the runner, but not re-runnable; acceptable.
    - Every existing company gets an "Unassigned" department, and supervisors with a company are pointed at a department.
    - Supervisors without a company keep their legacy text.
  - **098.**
    - The backfill skips orphan company and supervisor ids. The NOT VALID foreign keys are handled explicitly.
    - The mirror trigger is created after the backfill, so student rows are untouched.
    - Dropping `trg_students_0_campus` is safe for the new code: every writer passes `campus_id`.
  - **099.**
    - `can_sign = TRUE` for existing supervisors.
    - New CHECKs are added with defaults that satisfy them. No NOT VALID/VALIDATE pattern is needed: every new constraint is on new columns whose defaults pass.
  - **Down files.** They mirror the ups. 094 down fails loudly (a raw unique violation) if cross-campus duplicates exist; this is already deferred, and only gives an unclear message.

### Issues

#### Critical (Must Fix)

**1. Notifications that name a student still reach every coordinator on every campus**
- **Where:** `backend/src/server.ts:1606-1629` (`notifyCoordinators`), used at:
  - `server.ts:1566` (hours completed, names the student)
  - `server.ts:5274` (attendance rejected, with the reason)
  - `server.ts:8730` (company feedback, names the student and rating)
  - `server.ts:10441` (document submitted)
  - `routes/appeals.ts:129` (appeal, names the student)
  - `routes/extensions.ts:2866` (concern reply)
  - `routes/extensions.ts:3500` (completion review request)
  - `routes/extensions.ts:4098` (final evaluation, names the student and score)
  - `routes/supervisorDesk.ts:573` (a supervisor's note about a named student, with a 140-character preview)
  - `routes/traineeRecord.ts:139` (feedback form)
- **What:** The helper selects every coordinator with a live coordinator grant, whatever its scope. The ledger's "must fix before beta" leak was closed only for the two concern-filed inserts. `check:scope` cannot see this because the SQL lives in a helper outside the handlers.
- **Why it matters:**
  - Production has one coordinator today, so nothing leaks yet.
  - The moment the Director or admin adds a second coordinator for the beta (a college coordinator, another campus), every coordinator gets other scopes' trainee names, evaluation scores and free-text supervisor notes.
  - No further deploy is needed for that to start. It breaks the plan's core promise: "one fail-closed scope resolver used by every query".
- **How to fix:**
  - Give `notifyCoordinators` a required `about: { studentId } | { companyId } | "programme"` and select recipients with `coordinatorCoversStudentSql("c.coordinator_id", "$1")`, as 1e866d1 did. For company-level events (agency suggested), use a company-scope variant. Only genuinely programme-wide events go to all.
  - Add a test that an AC-only coordinator gets none of the LN events above.
  - Do the same for the "your coordinator" card at `server.ts:8937-8947` and `9246-9252`. A student with no assigned coordinator is shown the oldest live coordinator on any campus.

#### Important (Should Fix)

**1. A supervisor's concern that names no intern is invisible to every campus or college coordinator**
- **Where:**
  - `services/studentScope.ts:157-163` (`concernInScope`)
  - `server.ts:7766` and the list at `server.ts:~7810` (`EXISTS … COALESCE(c.student_id, c.reported_student_id)`)
  - `server.ts:9904-9908` (notify a system grant only)
- **What:** `/api/complaints/supervisor` lets a supervisor file without `reported_student_id` (name typed, or none). Both ids are then NULL, so the concern matches no grant except `system`.
- **Why it matters:** Before Plan B the unscoped LN coordinator saw and was told of these. After deploy, production has no system-grant holder: such concerns are listed to nobody, counted for nobody, and notified to nobody. Workplace concerns go silently unread. That is a functional regression for 26-LN-600.
- **How to fix:** When the concern has no student, scope it by the filing supervisor (`supervisorScopeSql` on `filed_by_supervisor_id`), for the list, the counts, the action rows and the notification. Add a test.

**2. After deploy, nobody on production can change the all-programs requirements or the FM-13 form**
- **Where:** `services/requirementScope.ts:90-94`, `routes/extensions.ts` PUT `/api/coordinator/evaluation-form`.
- **What:** These rules need `seesEveryone`. Production will have one LN campus coordinator, an admin whose scope is always `none`, and no Director.
- **Why it matters:** The seeded requirements pack (e.g. Chest X-ray) and the FM-13 form freeze on production until someone holds a system grant.
- **How to fix (pick one before the production deploy):**
  - (a) Operational: run `npm run director:create` on production first. This also hands the office decisions to the Director, so the user must choose this.
  - (b) Code: mirror `requireOffice`. While no active Director exists, a coordinator whose campus grant covers every active, onboarded campus counts as covering every campus for these two rules. This is true for LN today.
  - Either way, put the step in the deploy checklist.

**3. GET /api/coordinator/instructors is an unbounded N+1**
- **Where:** `routes/instructorAccounts.ts:157-184`.
- **What:** It loads every instructor in the university. For each one it runs `SECTIONS_SQL`, then `blockInScope` once per section, then a `madeByMe` query. It is not paginated, which breaks the Global Constraint "every new list endpoint is paginated (max 100)".
- **Why it matters:** At beta scale (hundreds of instructors, several sections each) that is around 1,000 queries per page load for every coordinator.
- **How to fix:** One query that joins `instructor_sections` to blocks with `blockScopeSql`, plus `OR EXISTS(granted_by = $me)`, grouped per account, with `LIMIT/OFFSET` capped at 100.

**4. Create and edit paths write outside a grant narrower than a campus**
- **Where:**
  - `server.ts:6650-6660`: `resolvePlacement` is checked against the campus catalogue only, not `programInScope`.
  - `supervisorProblem` (`server.ts:~6595`): checks the supervisor exists, not that they are in scope.
  - Typed company matched by name in `placementService.applyPlacement:466-474` without `companyInScope`. The ledger lists this as pre-existing.
- **What:** A coordinator with only a college or program grant can create or edit a trainee into another program on the same campus. Any coordinator can attach a supervisor, or a company by name, from another campus.
- **Why it matters:**
  - The trainee vanishes from the creator's view (fail-closed) but becomes visible to another coordinator.
  - The out-of-scope supervisor gains access to that trainee's records through the supervisor scope.
  - With college coordinators in the beta, this is a real cross-scope write.
- **How to fix:**
  - Check `programInScope` (block via `blockInScope`) before the insert or update.
  - Check `supervisorInScope` for the chosen supervisor.
  - Check `companyInScope` for a matched company. Answer each the same as "does not exist".
- **When:** Before the beta; acceptable on staging.

#### Minor (Nice to Have)

1. **`StudentFilters.scope` is optional and means "every student"** (`studentScope.ts:50-51`, `concernInScope` `if (!filters.scope) return "TRUE"`). A future caller that builds filters by hand fails open. Already deferred in the ledger. Make the field required, with an explicit `"system"` marker.
2. **`supervisorScopeSql` (`scope.ts:350-355`) uses correlated `EXISTS` with `TRIM()`.** That defeats the indexes on a hot list. Fine at 600 supervisors × 1,000 trainees; revisit in Plan C as the ledger says.
3. **Bounded but unpaginated lists**, against the "max 100" constraint:
   - `/api/instructor/trainees` `LIMIT 500`, with a per-row `SUM` subquery (`instructor.ts:113-117`)
   - `/api/coordinator/instructors/choices` `LIMIT 500`
   - `/api/coordinator/companies/:id/departments` and `/branches` (no limit; small per company)
4. **The org-fixture race** (see triage). Fix the test so CI stays trustworthy.
5. **Existing production supervisors cannot submit FM-13 until they add a position and a signature specimen** (`profileCompleteness.ts:96-108`). This is per spec §8. Put it in the release note, and confirm the supervisor home nudge appears before the evaluation period.
6. **No test asserts that a coordinator sees a trainee with `block_id` NULL** (Review Focus 2, the coordinator half). Add one line to `scope.test` or `instructors.test` for `fx.noSection` and the AC campus coordinator.
7. **The deploy window and failed-deploy rollback.**
   - Railway runs `db:migrate` before swapping. While the old container serves, it reads `supervisors.department` (renamed by 097) and inserts students without `campus_id` (default trigger dropped by 098). It errors until the swap.
   - If the new build then fails its health check, the old code is left on the migrated schema.
   - Deploy in a quiet window, and have the 099→094 down sequence ready as the documented rollback.
8. **`notifyCoordinators` and other helper-held SQL are invisible to `check:scope`** (heuristic limit, documented). Add the notification helpers to the lint's guarded patterns, or ban unscoped `FROM coordinators` fan-outs, so Critical 1 cannot recur.

### Declined to judge
- `GET /api/coordinator/coordinators` (`extensions.ts:4220`) lists every coordinator on every campus. That is staff directory data, not trainee data; the spec is silent and it predates Plan B.
- The 282 "unmapped" allowlist entries. Per the Task 10 ruling, the matrix is representative and the middleware covers `:studentId` and record routes. Mapping all of them is Plan C/GO-NO-GO scope.
- Programme-wide audit entries (holidays, terms, settings) shown across campuses. Deferred to Workstream D by ruling.
- `GET /api/ojt-requirements?all=1` showing every campus, and requirement targets snapshotted at save. Both are already deferred, and requirement visibility is programme-wide by design.
- The 403 (not 404) for an all-programs requirement. Requirements are programme-wide and visible to everyone, so nothing is disclosed.
- Visual and UX quality of the role homes, RoleSwitcher, Instructor portal and verification pages. The e2e/axe evidence covers them, and the user reviews design locally.
- A role switch leaves the previous token valid until expiry. This is documented in `roles.ts` as the same account, with grants read per request, so no privilege is gained.
- A Director may revoke another Director's or the admin's grant (only their own is refused). Admin grants confer no trainee access, and the Director is the grant authority under D-22.
- Section grants given to an instructor are not auto-revoked when the granting coordinator's scope narrows. Already ruled.
- Timing differences between missing and out-of-scope lookups (1 vs 2 queries). Already deferred, low value at this scale.
- Behaviour on campuses other than LN going live (onboarding flow). No campus beyond LN is active, and onboarding is outside this plan.

### Recommendations
1. Before staging: fix Critical 1 (one helper change plus about ten call sites; add the `about` parameter so the compiler finds every call) and Important 1.
2. Before production: settle Important 2. Ask the user whether to create the Director now; if not, add the "only active campus" fallback. Add the deploy-window note to the runbook.
3. Before the beta: Important 3 and 4, then Minor 1, 3 and 8.
4. Fix the fixture race soon after, so a red CI means something.

### Assessment
**Ready to merge?** With fixes.

**Reasoning:** The scope architecture, the migrations and the five Review Focus guarantees are sound and well tested. But coordinator notifications still send student names and content to every coordinator on every campus (only the "New concern filed" notices were scoped), and on production supervisor concerns that name no intern, the all-programs requirements and the FM-13 form all end up handled or editable by nobody. Those must be fixed or settled before production.
