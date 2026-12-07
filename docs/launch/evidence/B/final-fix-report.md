# Plan B final review: fix wave report

Base `cbb3963` (local, `ui-redesign`). Commits:

- `ea9a5cd` Coordinator notices, cards, concerns and writes stay inside the grant; instructors list paged (backend and tests)
- `611f46d` The coordinator's instructor list loads a page at a time (frontend)
- evidence, audit and this report: `bdfc5a2` Plan B final review fix evidence; audit F-05 and F-09

Nothing pushed. Minor items 1-8 not touched, except that the scope lint now knows the two new concern helpers (needed for `check:scope` to pass, not Minor 8's broader rule).

## Per finding

### C1: coordinator notifications reached every coordinator on every campus

- `backend/src/auth/grants.ts:109` `CoordinatorAudience = { studentId } | { supervisorId }`; `:112` `coordinatorAudienceSql`; `:88` new `coordinatorCoversSupervisorSql` (the reach of `supervisorScopeSql` for one coordinator: system grant; the supervisor's company linked to the grant's campus, or Lingayen for a supervisor with no company record; or a trainee the grant reaches supervised by them or placed at their company). The grant-to-student clause is factored out (`grantReachesStudentSql`), shared with `coordinatorCoversStudentSql`.
- `backend/src/server.ts:1614` `notifyCoordinators(about, notification)`: `about` is a required first argument, so the compiler finds every call; there is no "every coordinator" form. Every call site now names its trainee:
  - `server.ts:1570` hours completed, `:5287` rejected log, `:5726` trainee concern filed (moved onto the helper), `:8764` company feedback, `:9945` supervisor concern filed, `:10475` document submitted
  - `routes/appeals.ts:130` appeal, `routes/extensions.ts:2888` concern reply (the trainee it is about, else the filing supervisor), `:3522` completion request, `:4122` final evaluation, `routes/supervisorDesk.ts:574` supervisor note, `routes/traineeRecord.ts:140` feedback form, `routes/htes.ts:346` agency suggestion (by the suggesting student)
- "Your coordinator" cards: `server.ts:8974` the student card picks only coordinators whose grant covers the student (assigned one first, then the longest-serving); `server.ts:9285` the supervisor card only coordinators who see the supervisor. With none covering, the card is null (the frontend already handles a null coordinator).

### I1: a supervisor's concern naming no intern was visible to system grants only

Rule chosen: such a concern belongs to the coordinators who can see the filing supervisor, by the existing `supervisorScopeSql` (company on a campus the grant reaches, or the supervisor has an intern inside the grant). It is the smallest rule already in the code; it means a campus or college coordinator on the company's campus sees it.

- `backend/src/auth/scope.ts:496` `concernScopeSql` (trainee clause, or naming no trainee: supervisor clause; both share the same values), `:514` `concernScopeCondition`.
- Used by: `services/studentScope.ts:164` `concernInScope` (dashboard pending count, coordinator actions); `server.ts:7063` search, `:7783` counts, `:7833` list, `:10918` concern evidence file; `routes/accountDetails.ts` resolution count.
- Record routes (`/api/complaints/:id/messages`, `/api/coordinator/complaints/:id/resolve`): `scope.ts:567` `CONCERN_STUDENT` also returns the filer, and `scope.ts:709` treats a concern with no trainee as the supervisor's, so it is checked with `supervisorInScope`. Before this, a coordinator of any campus could open and resolve such a concern by id (the other direction of the same bug).
- Notified: `server.ts:9945` (filed) and `extensions.ts:2888` (replies).
- `scripts/check-scope.ts`: `concernScopeSql(` and `concernScopeCondition(` added to the helpers the lint recognises.

### I2: shared FM-13 form and every-program requirements frozen without a system-scope account

Controller ruling implemented: `scope.ts:533` `systemScopeAccountActive` (an active Director, or an active coordinator holding a live system grant); `scope.ts:547` `sharedRecordsScope(pool, scope)` returns the coordinator's grants as covering every campus while none is active, the scope unchanged otherwise, and never widens a non-coordinator or a `none` scope.

- FM-13: `routes/extensions.ts:3907` `can_edit` and `:3920` the PUT gate.
- Requirements: `server.ts:10164` PUT `/api/coordinator/requirements/:id`, `routes/deliverables.ts:41` PUT `.../deliverable` (all three requirement checks use the shared scope there, so saving an every-program requirement's settings keeps it every-program rather than narrowing it to the coordinator's programs). New requirements (POST) still default to the coordinator's own programs: the ruling covers editing the shared ones only.

### I3: GET /api/coordinator/instructors unbounded N+1

`routes/instructorAccounts.ts:163`: one query (CTE: sections inside `blockScopeSql`, visible accounts, sections aggregated as JSON per account) plus one count query; `limit`/`offset` with default and max 100, `total`, 400 with the same words as `/api/director/grants`. Same visibility as before (a section inside the scope, or made by me with no section yet). Frontend `my-pwa/src/pages/coordinator/Instructors.tsx`: pages of 50 with "Show more (N left)", as `GrantsToReview.tsx` does.

### I4: create/edit writes outside the grant

All refused with 400 and "does not exist" words (the ids and names come in the body; this matches `supervisorProblem` and `resolvePlacement`), before anything is written:

- `scope.ts:449` `placementInScope` (the `traineeScopeSql` reach for a row not yet written); `server.ts:6628` `placementProblem`: a program outside answers "That program does not exist." (resolvePlacement's words), no program at all where the grant does not cover the campus "Choose one of your programs."; create `server.ts:6685`, edit (when the place changes).
- `server.ts:6598` `supervisorProblem`: a supervisor outside the scope answers "Selected supervisor does not exist." (same as missing); the student's current supervisor is still allowed, as an inactive current one was.
- Company by name: `services/placementService.ts:449` `typedCompanyProblem`: a recorded company outside the scope answers "That company does not exist."; called at create `server.ts:6685`, edit `:6829`, import `extensions.ts:994`; `applyPlacement` throws the same as a backstop (`placementService.ts:502`, `visibleTo`).
- Bulk import (`extensions.ts:931`, `:990`, `:994`): the same three checks, per row.

### Fixture race

- `scope.test.cjs` "revoked grant stops at the next request": its own throwaway coordinator (program grant), deleted in `finally`; the fixture's REVOKE account is no longer revoked.
- `instructors.test.cjs`: the exact `without_section` count moved to a new test on its own program, section and four trainees (expects exactly 2). Two more races showed up in the full runs and were fixed the same way: the instructor journal review used week 2026-01-12, the week `permissions.test.cjs` writes as the trainee (now 2026-01-19); the weekly digest test asserted on fixture supervisor A1, whom `permissions.test.cjs` reassigns at the same time (now its own two trainees and supervisors).
- `homes.test.cjs`: makes its own active system-scope coordinator, so its "(c) only staff covering every campus" test does not depend on whether another file has built the fixture yet (that is now a real state change under I2).

### Coverage gap (Review Focus 2)

`instructors.test.cjs` "a coordinator sees a trainee with no section": the AC campus coordinator lists and opens `fx.noSection`; the BSIT program coordinator opens it too.

## Calls I made

1. **I1 rule**: concerns naming no intern follow `supervisorScopeSql` on the filer (reuse of the existing supervisor visibility), not "coordinators of the supervisor's interns" only. A supervisor with no interns is still seen by the coordinators of their company's campus.
2. **I1 record routes**: also scoped (the opposite leak: any coordinator could open/resolve such a concern by id). Out of scope and missing answer the same 404 words.
3. **C1 card**: the assigned coordinator is shown only if their grant still covers the student; otherwise the longest-serving covering coordinator; none covering, no card.
4. **C1 agency suggestion** is about the suggesting student (their coordinators decide it), so it uses `{ studentId }`.
5. **I2 "system-scope account"**: an active Director, or an active coordinator with a live system grant. The admin's system grant does not count (the admin's scope is always none). POST of a new requirement is unchanged (own programs).
6. **I2 test isolation**: the "none active" state is made inside one open transaction on one connection (system grants revoked, Directors deactivated), seen only by a small express app of the test that runs the real `registerDeliverableRoutes` handlers on that connection, then rolled back. No other connection ever sees it, so `api.test.cjs` (which needs coordinators to keep office powers, and relies on its own system coordinator for FORM_IS_SHARED) is unaffected. The FM-13 GET/PUT are in `registerExtensionRoutes` (too many dependencies for a small app), so the "none active" state for the form is pinned at `sharedRecordsScope`, the one function both of its gates call; the "active" state is tested over HTTP on the real server.
7. **I4 company by name**: refused, not "kept as text". It cannot be kept as typed text: the 020 trigger `link_company_from_text` links any typed name to the company of that name. This tells the caller that some company has that name (a company name, not trainee data). A name with no record is still kept as typed.
8. **I4 no program**: a program or college coordinator creating a trainee with no program is refused ("Choose one of your programs."): such a trainee would be invisible to them and visible to the campus coordinator, the same cross-scope write. A campus coordinator may still create one.
9. **I4 import** fixed too (same paths, same checks), though the finding named create/edit.
10. **scope.test** "a new student ... takes the campus": its program-grant coordinator now names their program (the old call created a trainee outside the creator's grant, which I4 forbids).

## RED / GREEN evidence

RED, before any source change (`bash .superpowers/sdd/B-roles-scope-org/run-api-tests.sh test/notify-scope.test.cjs test/instructors.test.cjs`, log `docs/launch/evidence/B/final-fix-red.log`): 22 tests, 13 pass, 9 fail:

```
✖ the instructors list is paged ...            ?limit=0: ... 200 !== 400
✖ C1 a reply on a trainee's concern ...         the SM coordinator is not told  1 !== 0
✖ C1 an appeal ...                              the SM coordinator is not told  1 !== 0
✖ C1 a supervisor's note ...                    the SM coordinator never reads the note's preview  1 !== 0
✖ C1 a final evaluation ...                     the SM coordinator never sees the score  1 !== 0
✖ C1 the 'your coordinator' card ...            COORD-0001 does not cover the BIN trainee
✖ I1 a supervisor's concern naming no intern    the BIN coordinator ... is told  0 !== 1
✖ I4 a program coordinator creates ...          201 !== 400 (student B-FX-NS-N-P2 created in P2)
✖ I2 with no system-scope account active ...    TypeError: sharedRecordsScope is not a function
```

The coverage-gap test and the own-data count test passed at RED (they fill test gaps, no code change behind them); the I2 "system-scope account active" test passed (current behaviour, kept).

GREEN, targeted (`notify-scope`, `instructors`, `scope`, `homes`; `final-fix-green-targeted.log`): 56/56.

## Full API suite

Fresh PG18 on 5434, TZ=UTC, `run-api-tests.sh` with no arguments:

- Before the two extra race fixes (`final-fix-api-full-pre-race-fix.log`, and two further runs that showed the digest race, not kept): 704-705/706, the failures being the journal week and digest races described above (pre-existing, from tests sharing fixture rows with `permissions.test.cjs`).
- After: **run 1 706/706 pass** (`final-fix-api-full-run1.log`, 129.5 s), **run 2 706/706 pass** (`final-fix-api-full-run2.log`, 129.7 s), back to back; a third, **706/706** (`final-fix-api-full-run3.log`).

## Static checks

`final-fix-check-scope.log`: `check:scope` "All 379 routes are in the permission map and scoped (290 allowlisted)" exit 0; `lint` exit 0; `check:route-tests` "All 379 routes are named by a test" exit 0; `docs:architecture -- --check` matches, exit 0.
my-pwa: `npx tsc -b` exit 0 (`final-fix-tsc.log`), `npx eslint .` exit 0, no problems (`final-fix-eslint.log`).
Backend has no tsc step in CI; an ad-hoc `tsc --strict` (TypeScript 5) over `src/server.ts` gives the same 15 pre-existing errors before and after, no new one.

## Playwright (CI=1)

Fresh PG18 on 5434, migrate + seed, API on 5000 (HEAD `611f46d`), built site on 4173, `CI=1`, one worker, run in four consecutive chunks of the spec files in file order on the one database (`docs/launch/evidence/B/final-fix-e2e/summary.txt`, `playwright-1..4.log`):

- chunk 1: 28 passed; chunk 2: 80 passed, 4 skipped, **1 failed**; chunk 3: 21 passed; chunk 4: 22 passed. **Total 151 passed, 4 skipped, 1 failed** (156, the same count as the Task 10 run).
- The 4 skips are the existing conditional skips in `journeys.spec.ts`.
- **The failure is pre-existing, not from this wave:** `hard-copies.spec.ts` (failed on its retry too). Its `beforeAll` has the LN campus coordinator create a requirement (`POST /api/coordinator/requirements`) and then a trainee with **no program**; the trainee's upload of that requirement answers 400 "Select a valid document type." Since `4806d2b` (fix round 1), a campus coordinator's new requirement is asked of their campus's programs only (`defaultTargets`), so a trainee with no program is not asked of it. This wave does not change the POST route or `requirementScope.ts` (`git diff cbb3963 HEAD` touches neither); the last full Playwright run (152 passed) was on `9d1ad55`, before `4806d2b`. Not fixed here: it is a product question (should a requirement made by a campus coordinator reach their campus's trainees with no program?) outside the findings list.

## Audit

`docs/launch/01-audit-report.md`: F-05 now says what the final review fixed (C1, I1, I2, I4) and adds to *Remains* the two things left (audit-log entries about a concern with no intern still shown to a system grant only; the coordinator directory lists every campus). F-09 notes the paged instructor list (I3).

## Files changed

Backend: `src/auth/grants.ts`, `src/auth/scope.ts`, `src/routes/{accountDetails,appeals,deliverables,extensions,htes,instructorAccounts,supervisorDesk,traineeRecord}.ts`, `src/scripts/check-scope.ts`, `src/server.ts`, `src/services/{placementService,studentScope}.ts`; tests new `test/notify-scope.test.cjs`, changed `test/{homes,instructors,scope}.test.cjs`. Frontend: `my-pwa/src/pages/coordinator/Instructors.tsx`. Docs: `docs/launch/01-audit-report.md`, `docs/launch/evidence/B/final-fix-*`, this report.

## Concerns

- `services/auditScope.ts` still maps a concern to its student only, so audit-log entries about a concern with no intern are visible to a system grant only (not a leak; a visibility gap; noted in the audit).
- I2 makes the existence of an active system-scope account a global switch: once the Director (or a system coordinator) is made on production, the LN coordinator loses FM-13 and every-program requirement edits, by design. Worth a line in the deploy checklist.
- The I4 company-by-name refusal tells a coordinator that a company of that name exists on another campus (unavoidable without changing the 020 trigger).
- **Playwright `hard-copies.spec.ts` fails** (pre-existing since `4806d2b`, see above): a campus coordinator's new requirement does not reach a trainee with no program. Needs a decision: either `defaultTargets` also covers the campus's no-program trainees, or the spec gives its trainee a program.
- The Playwright run was split into four consecutive chunks on one fresh database (same order as a full run), because one tool call cannot exceed 10 minutes.
