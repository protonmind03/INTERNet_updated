# SDD ledger — plan: docs/launch/03-plans/B-roles-scope-org.md

Spec: docs/launch/02-design/B-roles-scope-org.md (incl. §11 calls after the builder check); decisions D-04, D-08, D-12, D-21, D-22. Branch ui-redesign (user's working branch), local commits only, never push (D-06). Foundation complete (fc5709d).
Start: HEAD fc5709d, 2026-12-03. Test runner: run-api-tests.sh in this workspace.

## Pre-flight scan

| Pair / task | Shared file or interface | Finding | Ruling |
|---|---|---|---|
| T1 fixture | campus codes | plan's fixture says campuses "LN, AL"; the codebase already has PSU's 9 campus codes in `services/staffIds.ts` CAMPUSES (LN Lingayen, AC Alaminos City, ...) | 094 seeds all 9 from CAMPUSES (only LN active/onboarded); fixture uses **LN and AC**; `campuses.code` matches staffIds codes; frontend list `my-pwa/src/lib/campuses.ts` stays the display copy |
| T1 ↔ T8 | `server.ts` student create (~6595) and import (`extensions.ts:883`) | T1 adds campus_id to these writers; T8 rewrites them for placement | sequential; T8 builds on T1's version |
| T2 | `assertTraineeInScope` "throws NotFound (404)" | foundation added `services/httpError.ts` (`NotFound`, `Forbidden`, `httpError`) — global handler only answers 4xx when `expose: true` | use `NotFound`/`Forbidden` from httpError.ts everywhere in B; never a plain Error subclass |
| T2 | `currentScope()` "throws under NODE_ENV=test" | tests run the API with NODE_ENV unset and `ALLOW_TEST_WRITES=true`; foundation's test-only guard is `ALLOW_TEST_WRITES==="true" && NODE_ENV!=="production"` | throw `ScopeMissingError` under that same guard; otherwise return `{kind:'none'}` and log under `err` |
| T3 ↔ T5 | `ROUTE_PERMISSIONS` "covering every route" | ~352 routes; mapping all in T3 is out of proportion; T3's tests need one representative route per matrix cell | T3 maps representative routes per cell + every route B adds; T5's lint requires each route to be in ROUTE_PERMISSIONS **or** `scope-allowlist.json` with a reason; allowlist must be empty before beta (GO-NO-GO line). Cost if wrong: unmapped routes stay unchecked until C/D map them |
| T6 | instructor creation "emails a one-time password via the job queue" | no OTP job exists yet (D Task 5 builds issuance); coordinators are created today by `POST /api/coordinator/coordinators` (extensions.ts:4014) with `nextStaffId` | instructors reuse the existing staff-creation path and staff ID kind `coordinator` (faculty block of 100 per campus); the temporary-password delivery stays as today until D Task 5 moves all account mail to the queue |
| T6 | audit F-37 owner "B Task 6" | `e2e/tests/pictures.spec.ts` freshStudent() times in at now−60 min (fails 00:00–01:00 Manila) | T6 also fixes F-37: time-in at a fixed Manila time of the test's own day |
| all | shared test DB, `node --test` runs files in parallel | B fixtures add campuses/coordinators/students to the same DB api.test.cjs uses | fixture rows use unique prefixes (`B-FX-...`) and campus AC; if an api.test.cjs assertion breaks from extra rows, fix that test to look only at its own data (never weaken) and list it in the report |
| all | logging | foundation: errors must be logged under the `err` key so `serializeError` strips values | convention in every B dispatch |
| T8 | trigger mirrors deployment → students vs. CI rule forbidding `UPDATE students SET company_id` outside placementService | the trigger is SQL, the rule greps TS | rule applies to `backend/src/**/*.ts` only |
| T6, T10 | frontend | use `frontend-design` skill; PSU palette; no blinking live indicator (user preference) | in dispatch |

Models: T2, T3, T4, T8 implementers on opus (scope/security, cross-file); others sonnet. Reviewers: opus for T2, T3, T4, T8; sonnet otherwise.

## Progress
Task 1: dispatched (BASE fc5709d, model sonnet)
Task 1: implementer DONE 242ebbe (374/374); academics read made campus-scoped by interim rule; down migration refuses when cross-campus duplicate names exist; review dispatched
Task 1: review: Important — academics endpoint scoped by interim staff-ID rule to keep 2 api.test assertions green (product change; Director would see LN only once AC has rows) → fix round 1: revert to unscoped, fix api.test ~5759-5790 to look at own/LN rows
Ruling: college and program names unique per campus (design only said short_code) — keep: two campuses may both have "Bachelor of Science in Information Technology", and no code looks names up globally (reviewer grep) — cost if wrong: none found
Ruling: reviewer's "fixture rows break migrations.test down/up" does not apply — migrations.test uses its own database since foundation b5b1669/bee2536 — cost if wrong: a CI failure that would show immediately
Task 1: carried into Task 2: drop the BEFORE INSERT default-to-LN triggers (094) once grants supply campus, so NOT NULL rejects an omitted campus
Task 1: minor (deferred): 094 down migration fails with a raw unique-violation on cross-campus duplicates — add a RAISE EXCEPTION pre-check with a clear message
Task 1: minor (deferred): UPDATE of students.campus_id does not re-link program_id (nothing moves students between campuses yet)
Task 1: minor (deferred): check resolvePlacement/seed-demo callers of loadCatalogue(pool) can't pick another campus's BSIT
Task 1: fix round 1/5 (1 addressed, 0 open — academics back to university-wide, tests filter to LN; commits 242ebbe..f99a34d)
Task 1: minor (deferred): GET /api/coordinator/campuses is coordinator-only (requireCoordinator) — Director may need it later via requireStaff
Task 1: complete (commits fc5709d..f99a34d, review clean after 1 fix round)
Task 2: dispatched (BASE f99a34d, model opus)
Task 2: implementer DONE_WITH_CONCERNS ddfa3f5 (388/388; rollback ok)
Ruling: students default-to-LN BEFORE INSERT trigger stays until Task 8 (which rewrites every student writer); Task 8 drops it and gives the ~17 api.test.cjs student inserts an explicit campus_id (behaviour-preserving, not a weakening) — cost if wrong: until Task 8 an AC student created without campus silently lands on LN (no AC campus is active)
Task 2: pre-review fix requested (correctness): concern 4 — out-of-scope vs. missing student must both answer 404 (existence disclosure); concern 5 — fixture director briefly made active (parallel-test flake: an active director removes coordinators' office powers)
Task 2: to reviewer as named risks: DB trigger auto-granting new coordinators/directors/admins; audit visibility change (coordinators now see non-student entries; admin reads whole log)
Task 2: pre-review fix 6c51177 (390/390): missing vs out-of-scope identical (404 on final-grade/overview; /performance keeps its existing 200 student:null for both); director scope tested at resolver level. Ruling: identical 200-null on /performance accepted — requirement is indistinguishability, and api.test:7017 pins 200-null — cost if wrong: none for disclosure
Task 2: review dispatched (opus)
Task 2: review (opus): Critical audit leak (entries about students resolving to NULL shown to every coordinator, extensions.ts:2459); Important: grants created by DB triggers (unaudited, LN default, clearing scopes re-grants campus); director backfill only active (reactivated director sees nothing); blocks/:id/students unscoped (academics.ts:443); admin reads whole audit log. Minor: extensions.ts:4342 fallback; StudentFilters scope-unset type default.
Ruling: the IT admin's audit view excludes entries about students (entity student/attendance/appeal/journal/document/evaluation/grade/message and any entry whose details name a student) — matches the standing "admin never reads student content" rule (admin.ts:36-38, D-21); the Director keeps the full log — cost if wrong: admin cannot audit student-related actions (Director can)
Ruling: grants are written explicitly by the code path that creates or changes an account (coordinator create, director:create/admin:create scripts, admin createAccount, coordinator scope save), granted_by = actor, audited; no DB trigger creates or widens grants; clearing a coordinator's scopes leaves NO grant; every director (active or not) gets a system grant — cost if wrong: a creation path missed → that account sees nothing (fail closed, visible)
Task 2: fix round 1 sent (Critical + 4 Important)
Task 2: fix round 1/5 implementer DONE_WITH_CONCERNS 0deebb7 (397/397; rollback ok; e2e not run)
Ruling: a coordinator sees audit entries they made themselves — they had access when acting; their ZIP-export entries name no students — cost if wrong: a coordinator whose scope later narrowed still sees their own past entries
Ruling: blocks POST skips out-of-scope students like missing ones (no 404) — same indistinguishability rule; api.test 5941 pins 200 — cost if wrong: none for disclosure
Ruling: Director scope page gains "Every student of their campus" (campus grant) — grants are the Director's to give (D-22); without it a cleared scope could not be restored — cost if wrong: one more checkbox; controller runs the director-portal e2e spec before accepting
Task 2: minor (deferred): StudentFilters.scope still optional in the type
Task 2: fix round 1/5 re-review: F1–F5 ADDRESSED; new Important: (N1) coordinator create under requireOffice (any coordinator while no active director — production has none) mints campus grants beyond the maker's own; (N2) audit allowlist not index-friendly (casts on indexed columns, unindexed image_url/file_path, TRIM on student_id, audit_entry_students twice) → O(audit × table)
Task 2: minor (deferred): own-entries rule outlives scope (suggest only when audit_entry_students is empty); director can grant inactive campus; scope page sends campus_codes[0] only and setGrants revokes section grants; createAccount actorId defaults ""; complaints COALESCE ignores reported student; scope PUT audit old/value omits campus_codes
Task 2: waiting for full Playwright run before sending fix round 2
Task 2: Playwright on 0deebb7: 139 pass, 4 skip (time-in window closed ~04:00 Manila), 0 fail — director-portal spec change verified
Task 2: fix round 2 sent (N1 grant minting under requireOffice, N2 audit allowlist scaling)
Task 2: fix round 2 implementer DONE_WITH_CONCERNS 5352513 (398/398; audit 5k rows 1709 ms → 31 ms; rollback ok)
Ruling: coordinator created on a not-yet-onboarded campus → 201 with NO grant (instead of 400) — fails closed (nothing passed on); api.test 4479 pins 201 for BGU/SM/UR/AC — cost if wrong: an account exists that sees nothing until the campus is onboarded and a grant is given
Task 2: minor (deferred): audit total COUNT still scans all rows (~20 ms at 5k) — cap or store student at write time if the log grows large; director campus_codes 400 for non-onboarded campus has no automated test (needs active director)
Task 2: fix round 2/5 (2 addressed, 0 open — maker can pass on only held grants; audit allowlist index-friendly, 31 ms at 5k; commits 0deebb7..5352513)
Task 2: minor (deferred): N1 test returns early if a director is active (can pass vacuously, scope.test.cjs:568/575/587); director scope-page inactive-campus refusal untested; stored ids with spaces hide entries (fails closed); 095 edited in place — dev DBs that ran old 095 must re-run 094→095
Task 2: complete (commits f99a34d..5352513, review clean after 2 fix rounds + 1 pre-review fix)
Ruling: Task 3 director cells are checked at resolver/permission level (can() + resolveScope on an inactive fixture director's grant), not through API sign-in — an active director removes coordinators' office powers and api.test.cjs runs in parallel — cost if wrong: director routes' middleware wiring is covered only by existing director-portal tests
Ruling: instructor rows exist in RULES now; their API cells are tested in Task 6 when the role can sign in — cost if wrong: none (role cannot sign in before Task 6)
Task 3: dispatched (BASE 5352513, model opus)
Task 3: implementer DONE_WITH_CONCERNS 8c4ca54 (601/601; 203 matrix tests; 27 KNOWN_GAPS)
Ruling: student/supervisor own-record routes may answer 403 for another person's id, provided a missing id gets the identical status and body — indistinguishable, nothing leaks; the 15 own-route cells leave KNOWN_GAPS — cost if wrong: inconsistency with coordinator routes' 404 (cosmetic)
Ruling: matrix additions accepted — student/supervisor message.send(own) (direct messages to their own supervisor/coordinator exist today); reads implied by writes; supervisor status PATCH maps to supervisorProfile.verify — cost if wrong: matrix wider than design table by those cells (documented in permission-matrix.md)
Ruling: POST /api/evaluations and PUT /api/coordinator/evaluation-form go on Task 5's allowlist ("code/matrix disagree; settled in Task 9 with FM-13 signing") — cost if wrong: unchecked until Task 9
Task 3: Task 4 scope extended: supervisor status PATCH and SCOPED_RECORDS routes' differing 404 message are Task 4 gaps too (12 cells)
Task 3: rulings sent to implementer for a small amendment before review
Task 3: amendment ee2b0b1 (601/601; KNOWN_GAPS 12: Task 4 scope holes + 4 message cells 403-vs-404); api.test:2469 changed to filter its own student (parallel audit writers); possible flake: api.test:2833 "monitoring can be narrowed to one term" failed once, passed twice
Task 3: review dispatched (opus)
Task 3: review agent hit the 5-hour usage limit mid-review (2026-12-02 ~22:40 Manila); resumed via SendMessage 2026-12-03 08:52 Manila
Task 3: review (opus, resumed): spec ✅; Important: supervisorProfile.verify probe can really deactivate api.test's LN supervisor in a parallel-run window; flake cause confirmed: account.create probe inserts an active LN student visible to api.test's coordinator between monitoring reads (api.test:2836)
Ruling: supervisor announcement.read (own: what is addressed to them) accepted as a design addition — label it as an addition in permissions.ts and the generated matrix — cost if wrong: none (they already receive those announcements)
Task 3: minor (deferred): KNOWN_GAPS cells pass on any failure — store an expected-problem pattern per gap (moot once Task 4 empties the list)
Task 3: minor (deferred): announcement.read/audit.read probes check status only; coordinator company.create/account.create probes lack an out-of-scope variant; B-FX messages and LN screening audit rows left behind by probes
Task 3: fix round 1 sent (supervisor race, monitoring flake, label the addition)
Task 3: fix round 1 implementer DONE_WITH_CONCERNS 94dd22d (permissions 203/203; full suite run1 601/601, run2 600/601 — monitoring flake again); F1 fixed (fixture-owned LN company/supervisor), F2 changed account probe to create a supervisor (no trainees), addition labelled
Task 3: root cause of monitoring flake: Terms page active-student count (extensions.ts:2109) is UNSCOPED (all campuses) while monitoring is scoped; trg_students_assign_term (021) puts any new trainee on any campus into the running term; scope.test 371/430-438 and org.test 49-80 create temporary active trainees
Ruling: the unscoped Terms count is a scope hole → added to Task 4 (scope it with traineeScopeSql) — cost if wrong: counts across campuses visible to a campus coordinator until Task 4
Ruling: temporary trainees in scope.test.cjs and org.test.cjs are created inactive (or removed) — test hygiene, done in Task 3 fix round 2 — cost if wrong: none
Ruling: audit-scope-perf test asserts the plan (index use, no per-row seq scan) and uses best-of-3 timing with a 2 s ceiling instead of a single 500 ms wall-clock under parallel load (failed 4/5 full runs) — cost if wrong: a real slowdown between 0.5 and 2 s goes unnoticed by this test (Phase 4 load test covers it)
Ruling: verify probe deactivates and restores the fixture's own supervisor instead of keeping it an active intern (concern 2) — accepted
Task 3: fix round 2 sent
Task 3: fix round 2 implementer DONE 6258cfd (3 full runs 601/601, no flake); Ruling: scope.test active trainee placed in no term (any term, even closed, would appear in the unscoped Terms list) — accepted
Task 3: fix rounds 1–2/5 (F1, F2, L, test hygiene, perf test all addressed; commits ee2b0b1..6258cfd)
Task 3: minor (deferred): perf test rejects a valid Bitmap Index Scan plan (fails safe); per-cell fixture rebuild only on reset probes — other mutating probes rely on their own finally; buildOrgFixture in .finally can mask a probe error
Task 3: complete (commits 5352513..6258cfd, review clean after 2 fix rounds)
Task 4: dispatched (BASE 6258cfd, model opus) — targets: the 12 KNOWN_GAPS + unscoped Terms active-student count (extensions.ts:2109)
Task 4: implementer DONE_WITH_CONCERNS 92a3af3 (610/610 twice; KNOWN_GAPS {})
Ruling: a supervisor with no company record counts as Lingayen (094's default; LN is the only active campus) — cost if wrong: such supervisors invisible to a future non-LN coordinator until they get a company
Ruling: Director (system by backfill) is not subject to the coordinator company/supervisor 404 checks — cost if wrong: a grantless test director sees companies/supervisors (every real director has a system grant)
Ruling: reassign with no in-scope interns answers 404 (was 409) — accepted (indistinguishability); multi-campus coordinators must pass campus_id to add a company (400 otherwise) — accepted
Task 4: deferred to Workstream C: what students/supervisors READ in GET /api/announcements is not scoped (only recipients are)
Task 4: pre-review fix requested (correctness): remaining unscoped supervisor details/reset-password and company-request decision routes; student-record routes validate the body before existence/scope (missing vs out-of-scope distinguishable, e.g. acknowledge 409)
Task 4: pre-review fix NEEDS_CONTEXT fc85d3d (613/613 twice): A done (supervisor details GET/PUT, reset-password, company-request decision, screenings PUT/DELETE); B done except acknowledge, complaints resolve, complaints messages POST, appeals PUT — api.test expects 400/409 for a MISSING record id
Ruling: those 4 api.test tests check input validation and use a missing id for convenience; move each validation assertion onto a real in-scope record (same status and message asserted) and add an assertion that a missing id gets the same 404 as out-of-scope; then make the 4 routes look the record up through scope first — not a weakening (every validation check still asserted) — cost if wrong: none
Task 4: pre-review fix part 2 DONE 1d2ab8f (614/614 twice); Ruling: moved validation assertions sit behind needsWrites (skipped without ALLOW_TEST_WRITES; CI and runner set it) — accepted, cost: none in CI
Task 4: review dispatched (opus)
Task 4: review (opus): spec ✅; Important holes outside the brief: (1) company-wide site visits (extensions.ts:4290/4311, personAnswer passes about.id null, scope.ts:475); (2) monitoringPlan.ts:74-83/104 companies + check-ins unscoped; (3) POST terms/:id/students unassigned/student_ids unscoped + terms/:id/close deactivates every campus; (4) blocks/:id/schedule (+preview, PUT blocks/:id) writes any block's students; (5) companyChoices.ts:230-263 lists every company, assign-company any company; (6) coordinator audit shows programme-wide entries from every campus
Ruling: term close deactivates only students in the closer's scope (terms stay university-wide); a Director (system) closes for all — cost if wrong: another campus's students in a closed term stay active until their coordinator closes it
Ruling: assign-company to an out-of-scope company answers the same 404 as a missing company — cost if wrong: none
Ruling: audit hole (6) — programme-wide entries (holiday, term, program, college, settings) are not personal data; per-campus filtering of them deferred to Workstream D (audit search/export) — cost if wrong: a coordinator sees other campuses' calendar/settings changes
Task 4: minor (deferred): missing vs out-of-scope cost 1 vs 2 queries on SCOPED_RECORDS/COMPANY_RECORDS/refusal (timing); supervisorScopeSql correlated EXISTS with TRIM in an OR (per-row subplan, hot list — fix with C's performance task); unscoped supervisor counts on company-records and dashboard (~7377); DELETE /api/coordinator/announcements/:id unscoped (with C's audience builder); student can probe coordinator ids via messages (acceptable)
Task 4: fix round 1 sent (holes 1–5)
Task 4: fix round 1 implementer hit the 5-hour usage limit (no edits made; HEAD 1d2ab8f); resumed 2026-12-03 14:34 Manila
Task 4: fix round 1 implementer DONE_WITH_CONCERNS b595037 (619/619 twice; H1–H5 closed); remaining: blocks schedule validation-before-scope (api.test "one schedule is set for a block" uses missing block 999999999) — same ruling as the 4 routes; POST /blocks unscoped program — close now
Task 4: fix round 1 complete 7a1caf0 (620/620 twice); latent flake: api.test block test picks program by short_code BSIT with no campus filter (could pick AC fixture program)
Task 4: fix round 1/5 re-review: H1–H5 ADDRESSED; new Important: my term-close ruling leaves a term half closed (is_closed set for all while out-of-scope students/blocks stay active; no one can finish it); reopen unscoped (reactivates closed_student_ids of every campus)
Ruling (revises the earlier term-close ruling): closing a term is refused with 409 while active students or blocks outside the closer's scope remain in it (message gives counts only, no names); a system grant (Director) closes for all; reopen is refused likewise unless every closed student is in the reopener's scope (system: all) — cost if wrong: a campus coordinator must ask the Director to close a shared term
Task 4: minor folded into round 2 (one line): api.test block-schedule program lookup gets a campus filter (LN)
Task 4: minor (deferred): idor unassigned:true case moves non-fixture term-less students temporarily (restored by dropTerm); a section grant counts as its whole program in programInScope (section-only coordinator can create blocks in the program)
Task 4: fix round 2 sent
Task 4: fix round 2 implementer stalled (watchdog, 600 s) after term tests went green; changes uncommitted in extensions.ts, api.test.cjs, idor.test.cjs; resumed to finish full suite + commit
Task 4: fix round 2 implementer DONE ec7cdef (621/621 runs 15–16; run 13 race in the new test fixed with test-owned trainees)
Task 4: minor (deferred to Task 8): trg_students_assign_term (021) puts every API-made trainee into the running term for a moment, on any campus — a rare window where api.test's term-close gets 409; Task 8 (placement rewrite) should make term assignment campus-aware
Task 4: fix round 2/5 re-review: T1 ADDRESSED; new Important: race — a student committed to the term between the scope check and the UPDATE (READ COMMITTED) is deactivated anyway (half-closed again, narrow window)
Task 4: minor (deferred): reopen recomputes blockIds (duplication); reopen counts students no longer in the term as out-of-scope (needless refusal edge case)
Task 4: fix round 3 sent (close UPDATEs ANDed with the closer's scope + post-update recheck in the same transaction, rollback + 409 if out-of-scope actives exist)
Task 4: fix round 3 implementer DONE ea4c70a (622/622); race test uses a temporary trigger on students limited to its own term
Task 4: fix round 3/5 (1 addressed, 0 open — close UPDATEs scoped + in-transaction recount + rollback; commits ec7cdef..ea4c70a)
Task 4: minor (deferred): race-test trigger CREATEs outside try (function leaks if CREATE TRIGGER throws) and no lock_timeout on its DDL; tiny remaining windows (join after recount before COMMIT); "1 student ... belong" grammar
Task 4: complete (commits 6258cfd..ea4c70a, review clean after 2 pre-review fixes + 3 fix rounds)
Task 5: dispatched (BASE ea4c70a, model sonnet)
Task 5: implementer DONE 897b59b (625/625; allowlist 294: 273 not-yet-mapped routes, 15 known gaps, 2 FM-13, 2 director, 2 requirements, 2 pre-auth)
Ruling: services/coordinatorScope.ts stays as a thin re-export while 9 route files import it — deleted when those imports move to auth/scope (cost: none)
Task 5: review dispatched (sonnet)
Task 5: review (sonnet): spec ✅ mostly; Important: (A) OWN_RECORD regex accepts any auth.id (check-scope.ts:51,98) — too lenient; (B) unparsed registrations silently skipped (non-literal paths, other receivers, app.all/route/use); (C) stale allowlist entries never fail, allowlist `continue` also skips the ROUTE_PERMISSIONS rule, empty reasons allowed
Task 5: minor (deferred): last route in a file swallows trailing helper text; covered.has(route.path) ignores method; doesNotMatch assertion passes trivially on crash (paired with status elsewhere)
Task 5: fix round 1 sent (A, B, C + tests for allowlist, stale, own-record, permissions paths)
Task 5: fix round 1 implementer DONE 9479629 (633/633; allowlist unscoped 25 + unmapped 290); 11 newly flagged routes allowlisted "to be checked or scoped" (must be cleared before beta via GO-NO-GO)
Task 5: fix round 1/5 re-review: A, B, C ADDRESSED; new Important: inline-fn exemption matches a parenthesised sub-router (check-scope.ts:786-790); app.use(subRouter) with no path not flagged (783)
Task 5: minor (deferred): student_id=$n proximity check (~700 chars) lenient; sameId result not checked to lead to a 403; chained express.Router().get not matched; 11 "to be checked or scoped" entries share a generic reason (triage before beta)
Task 5: fix round 2 sent
Task 5: fix round 2 implementer DONE 43ca384 (634/634; app.use(requestId) exempted via PLAIN_MIDDLEWARE)
Task 5: fix round 2/5 (S1, S2 addressed; commits 9479629..43ca384)
Task 5: minor (deferred): PLAIN_MIDDLEWARE name-based exemption (requestId) global and untested; call-expression app.use (express.Router(), buildApiRouter()) exempt; inline-fn first arg exempts a whole app.use with a router behind it
Task 5: complete (commits ea4c70a..43ca384, review clean after 2 fix rounds)
Task 6: dispatched (BASE 43ca384, model sonnet; review on opus) — includes F-37 fix and instructor permission cells
Task 6: implementer DONE_WITH_CONCERNS 7951785 (F-37) + c78e367 (API 640/640; Playwright 144 pass; rollback 096↔094 ok)
Ruling: F-37 time-in at 08:00 Manila of the test day, capped at 11 h old (the app refuses > 12 h) — accepted
Ruling: RoleSwitcher shows for > 1 distinct role, not > 1 grant — accepted
Ruling: Director revoke is backend-only until Task 10 (Director home); "Needs follow-up" = at_risk and "Pending review" = journals not returned and not instructor-reviewed — accepted provisionally, to confirm with the user
Ruling: section grants given to an instructor are not auto-revoked when the granting coordinator's scope narrows; the Director can revoke — cost if wrong: an instructor keeps a section the coordinator no longer manages
Task 6: named risk for review: instructor-only accounts listed as coordinators and counted by the "last active coordinator" guard; check-scope comment added on PUT /api/attendance/:id/break
Task 6: review dispatched (opus)
Task 6: review (opus): Critical C1 — signInRole falls back to "coordinator" when no live grant (roles.ts:41) → revoked instructor signs back in with a coordinator token reaching office routes; Important I1 weekly digest emails at-risk names to instructors (insights.ts:528-537); I2 last-coordinator guard counts instructors (extensions.ts:4280, adminAccounts.ts:167); I3 instructor sections not checked against block term (instructorAccounts.ts:84, scope.ts:161); Minor M1 notifications/messages/"your coordinator" picker include instructors; M2 /api/events lacks instructor; M3 instructors list N+1 + madeByMe filters; M4 RoleSwitcher focus/announce; RoleShell.tsx shows as binary in the diff
Ruling: starting password typed by the coordinator (today's staff path) stands until Plan D Task 5 issues OTPs — pre-flight ruling, confirmed
Ruling: "is a coordinator" = holds a live coordinator grant everywhere (sign-in role resolution, requireCoordinator/requireOffice/requireStaff, digests, last-coordinator guard, concern notifications, message recipients, "your coordinator" picker) — fixes C1, I1, I2, M1 at the root — cost if wrong: a legacy coordinator row without a grant loses access (backfill gave every coordinator a grant)
Task 6: fix round 1 sent (C1, I1, I2, I3, M1 + check RoleShell.tsx encoding)
Task 6: fix round 1 BLOCKED (as instructed): api.test throwawayCoordinator (~14103) inserts a grantless coordinator and logs in; 3 tests fail (641/644); RoleShell.tsx NUL byte fixed in a separate commit
Ruling: throwawayCoordinator also inserts a live LN campus grant (explicit grant in a test fixture; nothing asserted changes) — cost if wrong: none
Ruling: a coordinator on a not-yet-onboarded campus (no grant) cannot sign in until granted — fail closed, consistent with Task 2 N1 ruling
Ruling: I1 extended — the digest's coordinatorAlerts must be scoped per recipient's grant (at-risk names outside a coordinator's scope are a leak), not only limited to grant holders
Task 6: fix round 1 implementer DONE 0bc7ff9 (RoleShell NUL) + 4760e3f (API 644 ×2, 0 fail; instructor/supervisor/director e2e specs pass)
Task 6: minor (deferred to C dashboard): digest MOA alerts name companies outside the reader's scope (company names, not personal data); org.test "every … has a campus" reads shared state (gap fixed, still shared-state); /api/events for instructors, instructors list N+1/madeByMe, RoleSwitcher focus/announce
Task 6: fix round 1/5 (C1, I1, I2, I3, M1 addressed; commits c78e367..4760e3f)
Task 6: minor (deferred → final review triage): /api/logout behind enterScope — a just-revoked faculty token is not added to revoked_tokens (works again if re-granted, until expiry); sessionGuard ignores ROLE_REVOKED; revoked dual-role account can't switch to instructor without re-sign-in; scope.test:1139 hand-signed token no longer exercises the no-campus branch; coordinator lists (extensions.ts:4148, director.ts:117) show pure instructors
Task 6: PRE-EXISTING LEAK (→ final review triage, must fix before beta): concern notifications go to every live coordinator on every campus, not scoped to the trainee
Task 6: complete (commits 43ca384..4760e3f, review clean after 1 fix round)
Task 7: dispatched (model sonnet)
Task 7: implementer DONE_WITH_CONCERNS 6e3f622 (departments 4/4; Playwright 141 pass; full API suite NOT re-run after last fixes); api.test supervisor-import expectation changed to null for "Acme" (typed department dropped when company unknown)
Ruling: when no matching company/department exists, the typed department is kept in legacy_department (holding text) and responses show department_name ?? legacy_department; restore the original api.test expectation — no silent data loss — cost if wrong: free text lingers until the company is created and the supervisor re-placed
Ruling: supervisors.branch_id unset for now (Task 8 sets branch with deployments); no department delete route (Unassigned + rename only); backfill merges case/whitespace variants only — accepted
Task 7: pre-review fix requested (restore expectation + holding text; full suite re-run)
Task 7: pre-review fix DONE 307efb3 (649/649 ×2; legacy holding text on all write paths; api.test expectation restored)
Task 7: review dispatched (sonnet)
Task 7: review (sonnet): spec ✅; minors only
Task 7: minor (carried into Task 8): placeSupervisor name lookup prefers NULL branch — once branch_id is set, re-sending the name moves a branch supervisor to the main-office department; keep the current department when its name matches
Task 7: minor (deferred): coordinator Supervisors form still sends free text (use the profile's select); CompanyDepartments FormError placement/role=alert; audit keep list lacks department_id; 097 RENAME not re-runnable (fine under runner)
Task 7: complete (commits 4760e3f..307efb3, review clean)
Task 8: dispatched (model opus) — carries: drop students default-to-LN trigger + explicit campus in ~17 api.test inserts (Task 2 ruling); campus-aware term assignment (Task 4 deferral); placeSupervisor branch-name minor (Task 7)
Task 8: implementer hit the WEEKLY usage limit (reset 2026-12-06 20:00 Manila) with work uncommitted (14 files + new 098/placementService/tests); resumed 20:08 Manila
Task 8: implementer DONE_WITH_CONCERNS 282fb59 (659/659 ×2; Playwright 145; rollback ok)
Ruling: six writers rewritten together rather than one at a time — accepted (full suite twice green; review checks each writer)
Ruling: completed/dropped/terminated keep the deployment open (last placement stays visible) — accepted
Ruling: test fixtures may write students.company_id/supervisor_id directly (CI rule covers backend/src only) — accepted
Ruling: 5b — terms have no campus; trigger unchanged; Task 4's scoped Terms count removed the flake cause — accepted
Task 8: to reviewer: clearing with an Unassigned department leaves status seeking and there is no department picker in the app (nobody can reach deployed via UI); deleting a company cascades deployment history
Task 8: review dispatched (opus)
Task 8: review (opus): spec ✅; Important: (1) linkTypedStudents (and backfill) create deployed-in-Unassigned while new clearances stay seeking; (2) lock-order deadlock risk companies vs placeTrainee; (A) no department picker → UI placements stay seeking forever (status wrong at source; beta-blocking once status is read); (D) deployments.company_id ON DELETE CASCADE drops history
Ruling: backfilled rows (cleared under the old process) are exempt from PR-042's department requirement; every NEW path (incl. linkTypedStudents) uses the starting-status rule — document in design §11 — cost if wrong: legacy trainees show deployed with an Unassigned department until a coordinator records one
Task 8: minor (deferred): deployments.term_id not synced on term change; completion approved without clearance stays seeking; check-scope placementWrites regex gaps (row-SET, quoted table, ON CONFLICT, concatenation, filename-only exemption); create/edit match typed company by name without company scope (pre-existing)
Task 8: fix round 1 sent (1, 2, A, D)
Task 8: fix round 1 implementer DONE 500bbec (663/663 ×2; Playwright 50 incl. new deployment-department spec; lock order fixed, not retry; RESTRICT; picker required in clearance when Unassigned; bulk clear skips Unassigned; fixed a scope.test flake + an existing axe failure)
Task 8: fix round 1/5 re-review: P1–P4 ADDRESSED; new Important: bulk clearing silently skips Unassigned trainees (Clearance.tsx:115) and the bulk API sets the clearance fact while status stays seeking (clearance.ts:229); out-of-scope same-class: semesters.ts:142-166 locks companies then students (reverse order)
Ruling: 098 edited in place is fine — it has run only on fresh local/test databases (never pushed)
Task 8: minor (deferred): lockTraineesOfCompany is a snapshot — a student newly matching the typed name is locked after the company (narrow window)
Task 8: fix round 2 sent (bulk clear feedback + API guard, semesters lock order)
Task 8: fix round 2 implementer DONE 8c57b8b (664/664; Playwright 6 incl. bulk-skip; lock-order trace: no other company→students path)
Task 8: fix round 2/5 (B1, B2, B3 addressed; commits 500bbec..8c57b8b)
Task 8: minor (deferred): no test for carry-over lock order; Clearance skipped role=status panel inserted pre-filled (announce reliably by rendering empty first); skipped list not cleared on filter change; deployment-department spec needs DATABASE_PUBLIC_URL (CI e2e env sets it); deployments.test trainee() helper dropped program_id
Task 8: complete (commits 307efb3..8c57b8b, review clean after 2 fix rounds)
Task 9: dispatched (model sonnet; review sonnet — weekly-limit pacing) — also settles allowlisted POST /api/evaluations and PUT /api/coordinator/evaluation-form
Task 9: previous implementer lost with the session (no commit, clean tree); re-dispatched 2026-12-07 from task-9-brief.md (BASE 8c57b8b, sonnet)
Task 9: implementer agent a523004118630fedd (resume for fix rounds)
Task 9: implementer DONE_WITH_CONCERNS f84b21a (679/680, 1 skipped; Playwright 146; check:scope clean, 3 allowlist entries settled; rollback 099 ok)
Task 9: concerns: designation letter/valid ID recorded as seen (reference+date), not uploads; existing supervisors backfilled can_sign TRUE, new default FALSE; suspended supervisor refused on every non-GET write except own account; POST /api/evaluations now scope-404s before validation; tests written after code (RED by disabling check); no stall notification; company fields not on read-only page
Task 9: review dispatched (sonnet)
Task 9: review (sonnet): spec ✅; Important I1: PUT /api/coordinator/evaluation-form marked scope system but not enforced — any campus coordinator rewrites the one FM-13 form for every campus; probe only asserts 400 on empty body
Task 9: minor (deferred): seed/fixture esignature_path placeholders point at no file; own-profile save is two queries, not one transaction; restore allowed from verified (silent demotion); suspended exemptions (/api/push, /api/me/*, /api/auth/*) untested beyond regex; supervisor consent reuses student-oriented draft notice
Task 9: minor (deferred → final review): §8 privacy consent 'blocks everything' not enforced for supervisors (banner only); §8 'assigning above capacity warns' — max_trainees stored, nothing reads it; no stall notification for suspended supervisors' interns; company fields absent on read-only company page
Ruling: the shared FM-13 evaluation form may be edited only by staff whose resolved scope covers every campus (Director, or a system-level grant if one exists); a campus-scoped coordinator gets 403 — one form serves all campuses, so a campus grant must not rewrite it — cost if wrong: campus coordinators must ask the Director to change the form
Task 9: fix round 1 sent (I1)
User 2026-12-07: "carry on" after being shown the evaluation-form ruling and the can_sign TRUE backfill — both stand; run to the end without stopping
Task 9: fix round 1 implementer DONE c5ae045 (680/680; check:scope clean; system coordinator fixture, no director activated)
Task 9: fix round 1/5 (1 addressed, 0 open — evaluation-form system scope enforced via seesEveryone + failing-capable tests; commits f84b21a..c5ae045)
Task 9: minor (deferred): api.test systemCoordinatorToken B-FX-API-SYSCOORD not cleaned up (idempotent inserts; check B-FX sweep)
Task 9: complete (commits 8c57b8b..c5ae045, review clean after 1 fix round)
Ruling: Task 10 allowlist bar — the 'unscoped' section must be empty or each entry carry a specific, checked reason (the 11 'to be checked or scoped' entries are cleared: scoped or given a real reason); the 'unmapped' section (routes not yet in ROUTE_PERMISSIONS, matrix lists representative routes) may keep its shared reason — mapping ~290 routes is not this plan's scope (§5 matrix is representative) — cost if wrong: Plan C/beta must map them before GO
Ruling: Task 10's 'request code review' step is the controller's whole-branch final review, not something the implementer dispatches
Task 10: dispatched (BASE c5ae045, model opus)
Task 10: implementer agent a7eccc7b518b76e8a (resume for fix rounds)
Task 10: 05:28 found stalled since 02:44 (waiting on dead background run; e2e evidence missing; audit+evidence uncommitted); resumed with: kill orphan API, run Playwright CI=1 foreground, commit, correct report
Task 10: implementer DONE_WITH_CONCERNS 1e866d1, 9d1ad55, a857edb (API 688/688; permission+IDOR 230/230; homes 8/8 RED first; rollback 099→093→099 clean; check:scope 0 unscoped / 290 unmapped; Playwright CI=1 152 pass 4 skip 0 fail incl 6 role-homes with axe)
Task 10: concerns: GO-NO-GO 'allowlist empty' not met (290 unmapped); ojt_requirements has no campus → campus coordinator's requirement reaches all campuses; supervisor nudge lists coordinator-only fields; /api/director/grants page max 100 (was 1000); announcements read + DELETE unscoped (Workstream C, F-05)
Task 10: review dispatched (sonnet)
User 2026-12-07 ~06:00: pushed ui-redesign f5e29ad..a857edb to origin (test site). Production: 'make it live' AFTER Task 10 review + whole-branch review + fixes + staging check + production backup (user chose 'After review')
Task 10: review (opus): spec ❌; Important I1: supervisor home lacks deployment/department facts (ProfileNudge swapped in, not in Calls); nudge above review queue lists coordinator-only fields → never clears; I2: POST/PUT /api/coordinator/requirements cross-campus writes behind inaccurate // scope: reason (applies_to.program_ids/block_ids exist, deliverables.ts:37-48); audit F-05 Remains omits it, F-07 overstated
Task 10: minor (deferred): document undo returns 409 not 404 for another supervisor's doc (extensions.ts:744, test pins 409); PUT /api/tasks/team/:groupTaskId validates body before ownership (400 vs 404); director htes subqueries unscoped (harmless with system grant); concernInScope 4th copy of concern-scope SQL; role-homes.spec serial coupling + leftover data; GrantsToReview busyProcess='students'; homes.test Director no-grant via stand-in gate; admin academics counts may be 0 without system grant (unverified); 'grants to approve' read as review/revoke (no pending state) — confirm with user
Ruling: requirements scoping — a campus coordinator's new untargeted requirement is targeted to the programs in their scope; PUT/deactivate of a requirement whose applies_to targets nothing in the actor's scope → 404 (before body validation); an untargeted (all-programs) requirement may be edited only by system-scope staff (403 otherwise) — mirrors the FM-13 ruling — cost if wrong: a campus coordinator can't edit an old all-programs requirement without the Director
Task 10: fix round 1 sent (I1, I2)
Task 10: fix round 1 implementer DONE_WITH_CONCERNS 4806d2b, cbb3963 (homes 14/14 RED first; role-homes e2e 6/6; full API 694/694 on 3rd run — run1 2 updated requirement tests + 1 race, run2 1 race; check:scope clean)
Task 10: calls: out-of-grant program/block → 400 'does not exist'; mixed in/out targets → 403; empty program list from campus coordinator = all their covered programs (snapshot at save)
Task 10: GO-LIVE ITEM (user decision): production coordinator 26-LN-600 can no longer edit seeded all-programs requirements — needs a system grant holder (Director pending) before go-live
Task 10: minor (deferred → final review): campus requirement targets snapshot programs at save (new programs left out); pre-existing org-fixture race between test files (scope.test, instructors.test fail once in full runs, pass alone) — CI flake risk
Task 10: re-review dispatched (sonnet)
Task 10: fix round 1/5 (2 addressed, 0 open — supervisor home placements + self-fillable nudge below queue; requirements scoped via requirementScope.ts; commits a857edb..cbb3963)
Task 10: minor (deferred): GET /api/ojt-requirements?all=1 still every campus; InternPlacements narrowed by group filter
Task 10: complete (commits c5ae045..cbb3963, review clean after 1 fix round)
Final review: dispatched (opus) on fc5709d..cbb3963 (code-only package .superpowers/sdd/B-roles-scope-org/final-review-fc5709d..cbb3963-code.diff)
Final review (opus): With fixes. Critical C1 notifyCoordinators (server.ts:1606, 10 call sites) + 'your coordinator' card (server.ts:8937, 9246) not scoped to the student. Important I1 supervisor concern naming no intern visible only to system grants (studentScope.ts:157, server.ts:7766, 9904) — regression; I2 nobody on production can edit all-programs requirements / FM-13 (no Director); I3 GET /api/coordinator/instructors unpaginated + N+1 (instructorAccounts.ts:157); I4 create/edit writes outside grant (student in other program; supervisor/company from other campus). Review Focus 1-5 pass. Migrations safe on production data (deploy in quiet window, down scripts ready). Fixture race = test problem (~1 in 3 full runs).
Ruling: I2 — while no active Director or other system-scope account exists, an office coordinator (requireOffice pattern) may edit the shared FM-13 form and all-programs requirements; once a system-scope account is active the restriction applies — keeps production's only coordinator working and matches the existing office fallback — cost if wrong: a campus coordinator edits shared items until a Director is created
Ruling: final fix wave = C1, I1, I2 (fallback), I3, I4, fixture race (CI flake), test that a coordinator sees a no-section trainee; other minors deferred to Plan C/D (student filter scope optional-default, lint blind to helper SQL, 500-capped lists, release note: supervisors need position + signature for FM-13)
Final review: fix wave dispatched (opus)
Final review: fix agent ad797e5cf05b8b539 (base cbb3963); report final-fix-report.md

## Final fix wave result (2026-12-07 ~12:20)
- Agent ad797e5cf05b8b539 DONE_WITH_CONCERNS: ea9a5cd, 611f46d, bdfc5a2. API 706/706 x3 fresh DB; RED 9/22 before fix; check:scope/lint/route-tests/architecture/tsc/eslint clean. Playwright CI=1 151 pass / 4 skip / 1 fail (hard-copies.spec.ts:53).
- hard-copies failure origin 4806d2b: campus coordinator's untargeted requirement → in-grant programs only; test trainee has no program → not asked → upload refused.
- Ruling: fix the test (give its made-up trainee a program inside the e2e coordinator's grant); no product change. Real trainees are enrolled in a program. Cost if wrong: a trainee saved with no program gets no campus-coordinator requirement until a program is set → release note + Plan C item (coordinator sees no-program trainee via LEFT JOIN, but requirements skip them — inconsistency).
- Residuals accepted (deferred Plan C/D): audit-log entries about no-intern concern visible to system grants only; coordinator directory lists every campus; company-by-name refusal reveals another campus's company exists; I2 global switch → deploy checklist.
- hard-copies fixed b35ad24 (1/1 pass).
- Final re-review (sonnet, cbb3963..b35ad24): ALL ADDRESSED (C1, I1, I2, I3, I4, race, no-section test, hard-copies), no new Critical/Important. Minors: sharedRecordsScope widens coordinator to full system scope in no-Director window (broader than ruling wording); company-name refusal reveals existence; concern notify errors now logged not surfaced.
- Ruling: accept the sharedRecordsScope breadth (matches requireOffice powers; production has one LN coordinator; window ends when Director is created) → deploy checklist. Final review CLEAN → push.
- Push b35ad24 to test site; CI green; staging SUCCESS; production backup 20261207-131112. Awaiting user go-live confirmation.
- GO-LIVE: user confirmed 'Make it live now' (2026-12-07 ~13:20); pushed b35ad24:main (ff from f5e29ad).
