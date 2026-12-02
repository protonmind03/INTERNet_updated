# 02 — Designs (Gate 2)

| Doc | Workstream | Depends on | Fixes |
|---|---|---|---|
| [B-roles-scope-org.md](B-roles-scope-org.md) | Roles, scope, campus, departments, deployments, supervisor/company profile | — | F-05 to F-10, F-25, F-32 |
| [C-unified-filters.md](C-unified-filters.md) | One filter engine, every screen, audience builder | B | F-02, F-03, F-14, F-26, F-27 |
| [A-form-template-lifecycle.md](A-form-template-lifecycle.md) | Template library, upload guard, maker-checker, archive, backup, notifications, pinning | B (notification scope) | F-01, F-11, F-16, F-17, F-28 |
| [D-admin-operations.md](D-admin-operations.md) | Errors, bulk jobs, load, security, privacy, ops center | — (quick wins first) | F-04, F-12, F-13, F-15, F-20 to F-23 |
| [E-pwa-readiness.md](E-pwa-readiness.md) | Offline submissions, safe update, budgets | A (cached templates) | F-24 |

## Build order

1. **Quick wins** (independent, small commits): form revision constants, error handler, pool/timeouts.
2. **B** (scope resolver + org model): blocks C and A notifications.
3. **C** and **A** in parallel worktrees (different tables, different routes).
4. **D** alongside C/A (mostly separate modules); **E** last.

## Migration numbering

094–099 B · 100–102 A · 103–107 D · C adds indexes and the `trainee_facts` view in 108–109. Every migration ships with a `down` script tested in CI (up → down → up).

## Phase 4 thresholds set now (so they can't move later)

| Gate | Pass |
|---|---|
| Load (k6), Lingayen beta model = 1,500 trainees, 120 supervisors, 15 faculty; 5× = 7,500 | p95 < 800 ms, p99 < 2 s, errors < 0.5% at 1×; errors < 2% and no data loss at 5× |
| Filter API | p95 < 300 ms at 12k trainees |
| Lighthouse (key screens) | PWA, performance, accessibility, best practices ≥ 90 |
| Accessibility | 0 axe serious/critical; keyboard-only journeys pass |
| Backup restore drill | full restore into a clean DB < 60 min, row counts and checksums match |
| RBAC | 100% of matrix cells and IDOR tests pass |
| Process conformance | every PR-xxx mapped to ≥ 1 passing test, or listed as deferred with a reason |

The Lingayen beta numbers are an estimate (no enrolment figure in the repo); confirm with the Director.
