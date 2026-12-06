# Design B — Role hierarchy, scope and organisation structure

Status: draft for review · 2026-12-02 · Fixes audit F-05 to F-10, F-25, F-32 · Rules: PR-042, PR-072 · Decisions: D-04, D-08, D-12

## 1. Why

Today each route remembers (or forgets) to apply a coordinator's scope; a coordinator without scope rows sees everything; there is no Instructor, no campus, no department and no deployment history (audit F-05 to F-10). Every other workstream (filters, announcements, template notifications, exports) needs one trustworthy answer to "which trainees may this person see?". B provides it first.

## 2. Goals, non-goals, anti-goals

**Goals**
- Six levels: Student (1), Supervisor (2), Subject Instructor (3), Coordinator (4), Director (5), System Admin (6).
- One **scope resolver** on the server that every list, record, export and audience query uses. Fail closed.
- Permission matrix as **data** (role × resource × action × scope), with a generated test per cell and an IDOR test per route.
- Campus as a first-class column now; Director portal UI for multi-campus later.
- Organisation: Campus → College → Program → Section (block) → Trainee; Company → Branch → Department → Supervisor; **Deployment** joins them with dates, hours and history.
- Supervisor profile with completeness meter and Required / Optional-Deferred / Coordinator-Verified fields; company profile with MOA validity, accreditation, slots per department.

**Non-goals**
- Logins for Campus Executive Director, Dean, Department Chair, Registrar (signatories only, D-08; Director question Q-06).
- Director multi-campus UI (model only).
- Replacing the per-role account tables with one `users` table (too risky this close to launch).

**Anti-goals** (a failure even if it "works")
- Any query that can return a row outside the caller's scope because a route forgot a helper.
- Hiding a button as the only control.
- Breaking existing sign-ins, tokens or the 325 passing tests.

## 3. Approaches considered

| Approach | Trade-off | Chosen |
|---|---|---|
| **One account per person + `role_grants` table** beside existing account tables; token carries the active role; role switch endpoint | Adds one table and a switch; no account migration | **Yes (user, D-12)** |
| Separate account per role | Simple code; two passwords; scope rules duplicated | No |
| Single `users` table replacing five account tables | Cleanest long-term; large migration and token changes weeks before launch | No (revisit after beta) |

## 4. Data model (migrations 094–099)

```sql
-- 094 campuses
campuses(id PK, code TEXT UNIQUE /* 'LN' */, name, is_active, onboarded_at)
-- backfill one row from institution_profile ('LN', 'Lingayen Campus')
ALTER colleges ADD campus_id FK NOT NULL (backfill LN)
-- program short_code unique per campus, not globally:
DROP UNIQUE programs(short_code); ADD UNIQUE (campus_id, short_code)  -- via college
ALTER students, companies ADD campus_id FK (backfill LN; companies may serve several campuses → company_campuses link table)

-- 095 role grants (faculty accounts = coordinators table, renamed concept "faculty")
role_grants(
  id PK, account_kind TEXT CHECK IN ('faculty','director','admin'),
  account_id TEXT, role TEXT CHECK IN ('instructor','coordinator','director','admin'),
  scope_kind TEXT CHECK IN ('system','campus','college','program','section'),
  scope_id INT NULL,  -- NULL only when scope_kind='system'
  granted_by, granted_at, revoked_at NULL, reason TEXT)
-- backfill: every coordinator → grant(coordinator, program/college rows from coordinator_scopes,
--           or campus LN when they had none: makes today's "sees everything" explicit)
-- every director → grant(director, system); every admin → grant(admin, system)
-- coordinator_scopes kept read-only for one release, then dropped (098).

-- 096 instructors: sections taught
instructor_sections(account_id FK faculty, block_id FK blocks, term_id FK, subject_code TEXT NULL)

-- 097 org structure
branches(id, company_id FK, name, address, municipality, province, latitude, longitude)
departments(id, company_id FK, branch_id FK NULL, name, slots INT NULL, UNIQUE(company_id, branch_id, name))
ALTER supervisors ADD department_id FK NULL, branch_id FK NULL  -- free-text department kept as legacy_department
deployments(
  id PK, student_id FK, company_id FK, branch_id FK NULL, department_id FK NOT NULL,
  supervisor_id FK NULL, term_id FK, start_date, end_date NULL, required_hours INT,
  work_arrangement TEXT CHECK IN ('onsite','hybrid','remote'), role_task TEXT,
  status TEXT CHECK IN ('seeking','deployed','on_leave','completed','dropped','terminated'),
  ended_reason TEXT NULL, created_by, created_at)
-- one open deployment per student: UNIQUE (student_id) WHERE end_date IS NULL
deployment_supervisors(deployment_id, supervisor_id, from_date, to_date NULL, changed_by, reason)  -- history
-- backfill: one deployment per student with a company_id; department = "Unassigned" row per company
--           (status 'deployed' when cleared_for_deployment_at not null, else 'seeking'); coordinators then fix departments.
-- students.company_id / supervisor_id stay, maintained by a trigger from the open deployment, so existing
--   queries keep working during migration of call sites.

-- 099 supervisor + company profile
ALTER supervisors ADD employee_id, position (= job_title), years_in_company, years_in_position,
  employment_status, can_sign BOOLEAN, authority_doc_path, prc_license, education, expertise TEXT[],
  max_trainees INT, schedule TEXT, site_visit_availability TEXT, work_arrangement,
  esignature_path, valid_id_path, privacy_consent_at, privacy_consent_version, orientation_on DATE,
  verification_status CHECK IN ('unverified','verified','suspended') DEFAULT 'unverified', verified_by, verified_at
ALTER companies ADD accreditation_status, accredited_on, accreditation_expires, municipality, province,
  allowances TEXT, safety_notes TEXT, working_hours TEXT  -- moa_start/moa_expiry, industry, hr_contact, lat/lng exist
```

Every migration has a tested `down` script (§9).

## 5. Permission matrix (data, not ifs)

`backend/src/auth/permissions.ts` exports one table:

```ts
type Rule = { role: Role; resource: Resource; action: Action; scope: 'own'|'supervised'|'section'|'grant'|'system'|'none' };
```

| Resource ↓ / Role → | Student | Supervisor | Instructor | Coordinator | Director | Admin |
|---|---|---|---|---|---|---|
| trainee profile | read/update own | read supervised | read section | read/update grant | read system | **none** (operational only) |
| attendance / DTR | create/read own | read/approve supervised | read section | read/override grant | read system | none |
| journals, weekly reports | create/read own | read/note supervised | read/review section | read grant | read system | none |
| evaluation (FM-13) | read own | create/sign supervised (needs `can_sign`+position) | read section | read grant | read system | none |
| deployment | read own | read supervised | read section | create/update/transfer grant | read system | none |
| company, department | read own company | read/update own company profile | read companies of section | create/update grant (campus) | read system | none |
| supervisor profile | read own supervisor | update own | read section's | read/verify grant | read system | account ops only |
| announcement / message | read own | send to supervised | send to section | send to grant | send system | system notices |
| form template | read published | read published | read published | read; acknowledge | **approve** (D-03) | upload/draft/publish-after-approval |
| audit log | — | — | — | read grant | read system | read system |
| accounts | — | — | — | create students/supervisors in grant | create coordinators/instructors | all account ops |

The test generator walks every cell: allowed cells must return 2xx with in-scope data; `none` must return 403; out-of-scope ids must return 404 (not 403, to avoid confirming existence).

## 6. The scope resolver (one place)

```ts
// backend/src/auth/scope.ts
resolveScope(auth): Promise<Scope>          // from role_grants + instructor_sections + supervisor/student identity
traineeScopeSql(scope, alias='s'): {sql, values}   // ALWAYS returns a clause; empty grant → 'FALSE'
assertTraineeInScope(scope, studentId)      // 404 when out of scope
companyScopeSql / supervisorScopeSql        // companies/supervisors linked to in-scope deployments, or campus for coordinators
```

- Middleware `withScope` runs after auth on every `/api/*` route and puts the scope in AsyncLocalStorage (pattern already used by `enterCoordinatorScope`).
- **Fail closed:** a query helper used without a scope throws in tests and returns `FALSE` in production with an error log.
- A CI check (extend `check-route-tests.ts`) lists routes that read `students`/`deployments` without going through `traineeScopeSql` or `assertTraineeInScope`; new violations fail the build. Existing violations are an allowlist that must shrink to zero before beta.

## 7. Role switch and tokens

- Token payload gains `activeRole` and `accountKind`. Old tokens (no `activeRole`) map to today's role, so nobody is signed out.
- `GET /api/me/roles` → grants. `POST /api/me/active-role {role}` → new token if the grant exists (audited).
- Frontend: a role switcher in the account menu when a person has more than one grant; each role keeps its own home (B3).

## 8. Supervisor profile (B2): field classification

| Field | Class | Blocks only |
|---|---|---|
| Full name, official email, company | Required at registration | — |
| Mobile, preferred channel | Optional-Deferred | — |
| Department, position | Optional-Deferred | signing FM-13 needs position; department needed before a trainee is deployed to them |
| Signing authority (yes/no + designation letter) | Coordinator-Verified | signing DTR certification and FM-13 |
| E-signature specimen | Optional-Deferred | signing FM-13 |
| Valid ID | Coordinator-Verified | verification |
| Privacy consent | Required at first sign-in | everything |
| Employee ID, years in company/position, employment status | Optional-Deferred | — |
| Max trainees (capacity) | Optional-Deferred (default 5) | assigning above capacity warns |
| Schedule, site-visit availability, work arrangement | Optional-Deferred | — |
| Orientation date, MOA reference | Coordinator-Verified | — |
| Verification status | Coordinator-Verified | suspended supervisors cannot approve anything |

**Recommend dropping:** PRC licence (rarely applicable; keep as free-text "licence, if any"), highest educational attainment and years in current position (no rule uses them, privacy minimisation). **Change:** "areas of expertise" kept only as tags used by placement matching.

Completeness meter = required + verified fields filled; banner until 100%; blocked actions explain exactly which field is missing.

## 9. Migration and rollback

- Each migration is additive first (new tables, nullable columns, backfill), then constraints `NOT VALID` → `VALIDATE` after backfill checks (orphan report via existing `db:fk-orphans`).
- `down` scripts drop only what the migration added; tested by `migrate up → seed → down → up` on a copy (Phase 4 item 12).
- Rehearsal on a restored copy of the staging DB before any push; production gets a fresh backup first (standing rule).

## 10. Tests (TDD order)

1. Scope resolver unit tests: each role × each grant kind; empty grant → nothing.
2. Generated permission-matrix tests (one per cell), seeded fixture with 2 campuses, 3 colleges, 5 programs, 4 companies with departments, trainees in every deployment status.
3. IDOR tests: for every `/api` route with an id param, an out-of-scope id returns 404 for every role (the five confirmed gaps first: reassign, supervisors, companies, HTE routes, message recipient).
4. Deployment: one open deployment per student; transfer writes history; department required; trigger keeps `students.company_id` in sync.
5. Role switch: token for a role without a grant is refused; old tokens still work.
6. Migration up/down round-trip.

## 11. Calls made after the builder check (2026-12-02)

- **Placement source of truth = `deployments`.** The six paths that write `students.company_id/supervisor_id` today (`server.ts:6595`, `server.ts:6706`, `extensions.ts:1443`, `companyChoices.ts:270`, `extensions.ts:2011`, `withPlacement`) are rewritten to call one `placementService` that writes the deployment; the trigger only copies deployment → students (read compatibility) and a CI grep forbids new direct writes. No two-way sync.
- New placements get the company's "Unassigned" department; moving to status `deployed` requires a real department (PR-042).
- Only migration 098's backfill may record `deployed` in "Unassigned" (those trainees were cleared under the old process); every later path starts seeking while in "Unassigned" (Task 8 fix round 1).
- Status precedence: `deployments.status` is authoritative; `cleared_for_deployment_at`, `completed_at`, `completion_approved_at` become facts the status transitions write, not separate truths.
- Capacity: company `slots` always enforced; department `slots` enforced too when set.
- **Campus resolution:** program text resolves within the campus of the acting coordinator's grant (imports, sign-up via invite link carrying campus); the `link_program_from_text` trigger (M/037:155) is rewritten to match on `(campus_id, short_code)`.
- **Fail closed before multi-role:** `loadCoordinatorScope` returning `null` = "everything" (`coordinatorScope.ts:52`) and `studentScope.ts` treating null as unscoped are replaced by the resolver in the same change that introduces `role_grants`; no multi-role token exists before that.

- **Instructor accounts (D-22):** a pure instructor is a row in `coordinators` (the faculty account table) with only an `instructor` grant; they use the staff sign-in page and land on the Instructor home. **Coordinators create instructors and assign `instructor_sections` within their own grant**; the Director sees and can revoke every grant; the admin keeps account operations (unlock, end sessions, deactivate) but does not assign roles.
- Instructor scope uses `instructor_sections` (block + term). Because `students.block_id` is nullable and cleared on term change (`semesters.ts:162`), a trainee with no block shows in the coordinator's "No section" list until assigned; the term carry-over flow asks for the new block. The Instructor home shows a count of "trainees in your program without a section" so the gap is visible.

## 12. Left to the builder

Exact column types, index choices (every FK and every filterable column gets an index: see C), naming of the faculty concept in code (`coordinators` table keeps its name in SQL; code refers to "faculty accounts").
