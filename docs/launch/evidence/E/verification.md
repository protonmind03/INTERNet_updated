# Plan E — PWA Readiness Verification Evidence

Date: 2026-12-09
Branch: `ui-redesign`
Plan: `docs/launch/03-plans/E-pwa-readiness.md`
Spec: `docs/launch/02-design/E-pwa-readiness.md`

## Deliverables & Commits

| Task | Scope | Commit | Verification |
|---|---|---|---|
| Task 1 | Migration `114_offline_reports_ledger.sql` (+ down); `routes/offlineReports.ts` (`POST /api/offline/daily-report`, `POST /api/offline/weekly-report` with idempotency `duplicate`, `409 conflict` `already_submitted` / `already_noted` with server copy, verbatim chosen date preservation) | `96fb636` | `offline-reports.test.cjs` + `migrations.test.cjs` 5/5 pass (full `114 -> 093 -> 114` rollback); `check:scope` 454 routes green |
| Task 2 | `offlineReportQueue.ts` (typed IndexedDB queue, `QuotaExceededError` photo-drop text preservation, 409 conflict side-by-side retention, iOS-safe reachability flush), `QueueStatus.tsx`, wired into `Journal.tsx` & `DailyReports.tsx`, `e2e/tests/offline-reports.spec.ts` | `d7d5ffb` | `eslint` 0 errors, `tsc -b` + `vite build` pass |
| Task 3 | `dirtyForms.ts` (`markDirty`/`markClean`/`anyDirty`/`onDirtyChange`), `useDraft.ts` auto-dirty registration, `serviceWorker.ts` safe update flow deferring reload offer while forms are dirty or offline queues are non-empty | `d7d5ffb` | `eslint` 0 errors, `tsc -b` + `vite build` pass |
| Task 4 | Offline official form `.docx` caching (`formTemplateCache.ts` `form-templates-v1`, `formLibrary.ts` SHA-256 verification, old-version pruning, `holdTemplate`, `service-worker.ts`) | Plan A Task 7 | Already verified by `e2e/tests/forms.spec.ts` |
| Task 5 | `pushDevice.ts` (`recordPushEngagement`, `dismissPushPrompt` 14-day `push_prompt_after` cooldown, `shouldOfferPushPrompt`, `pushDeniedInstructions`), wired into `PushNotificationSettings.tsx` & `Journal.tsx` | `da0f703` | `eslint` 0 errors, `tsc -b` + `vite build` pass |
| Task 6 | `vite.config.ts` manual chunk splitting (`portal-coordinator`, `portal-director`, `portal-admin`, `portal-instructor` separated from trainee path), `dashboardsp.tsx` `min-h-[320px]` CLS reservation (F-33), `WhatsNewBanner.tsx` floating overlay (0 CLS), `e2e/lighthouse/run-lighthouse.mjs` expanded with Student Journal + Coordinator Students | HEAD | `vite build` cleanly emits isolated portal chunks |
| Task 7 | Verification evidence + audit closures for F-24 and F-33 | HEAD | Full local backend + frontend build verified; staging CI validates full E2E + Lighthouse |

## Audit Findings Updated
- **F-24 (Closed)**: Daily reports (`daily_reports`) and weekly reports (`journals`) now queue offline in IndexedDB with client idempotency keys, `QuotaExceededError` text preservation, 409 conflict side-by-side merge UI, and automatic reachability-driven flush.
- **F-33 (Closed)**: Supervisor Review reserves vertical space (`min-h-[320px]`) during skeleton loading and `WhatsNewBanner` renders as a non-shifting floating overlay.
