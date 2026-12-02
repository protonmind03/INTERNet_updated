# 03 — Implementation plans (Gate 2)

One plan per workstream, each implementing the design of the same letter in `../02-design/`. Every task is test-first and ends in its own commit on `ui-redesign` (or a worktree branch merged back); nothing is pushed without the user's "push".

| Plan | Tasks | Depends on | Migrations |
|---|---|---|---|
| [00-foundation.md](00-foundation.md) | 6: rollback, pool/timeouts, error handler + request ids, pg-boss, shared test helpers, verify | — | none (rollback tooling) |
| [B-roles-scope-org.md](B-roles-scope-org.md) | 10: campus, grants + resolver, permission matrix, scope holes, scope lint, Instructor + role switch, departments, deployments, profiles, role homes | Foundation | 094–099 |
| [C-unified-filters.md](C-unified-filters.md) | 9: facts view, registry/builder, query API, exports, presets, filter panel, audience builder, migrate 35 screens, performance | Foundation, B 1–8 | 108–110 |
| [A-form-template-lifecycle.md](A-form-template-lifecycle.md) | 10: upload guard, schema + 24 forms, fields/diff/fill, lifecycle + approval, backup/purge/restore, notifications, pinning, Gotenberg PDF, screens, verify | Foundation, B 1–3 | 100–102 |
| [D-admin-operations.md](D-admin-operations.md) | 11: immutable audit, flags/read-only, shared limits, MFA + sessions, issued passwords, view-as, errors/health, imports + undo, restore test, settings/privacy/feedback, verify | Foundation (B 2 for view-as) | 103–107 |
| [E-pwa-readiness.md](E-pwa-readiness.md) | 7: offline report endpoints, typed queue, safe update, offline forms, push timing, Lighthouse fixes, verify | A 7 for task 4 | none |

## Order and parallelism

```
Foundation ──▶ B ──┬──▶ C (worktree c-filters)
                   ├──▶ A (worktree a-templates)        ──▶ E
                   └──▶ D (worktree d-ops; Task 6 after B 2)
```

Migration files are applied by filename and tracked individually, so C's 108–110 landing before D's 103–107 is safe; each set touches different tables. Rebase each worktree on `ui-redesign` before merging; run the full fresh-DB suite after each merge.

## Already done

- **F-01 quick win (2026-12-02, `ccc1e45`):** the 7 wrong form revisions corrected; `backend/test/form-revisions.test.cjs` compares `psuForms.ts` with the official page headers on every CI run. Plan A Task 7 retires both once the library serves every form.

## After the plans (Phases 4–5)

Phase 4 verification items 1–12 of the master prompt run against the thresholds fixed in `../02-design/README.md`; UAT scripts per role go in `../UAT/`; `../GO-NO-GO.md` is the final scorecard.
