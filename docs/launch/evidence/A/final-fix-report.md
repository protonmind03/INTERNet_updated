# Plan A final fix report (31d6ccd, 7795595)

Date: 2026-12-08
Branch: `ui-redesign`

## Commits
1. **`31d6ccd` — CI backend timeout fix (`48003737355`)**
   - Files: `backend/test/forms-pdf.test.cjs`, `backend/test/templates-pinning.test.cjs`, `backend/test/instructors.test.cjs`.
   - Switched private test servers from overlapping PID-derived ports to OS-assigned free ports; hardened `startServer()` / `stopServer()` / `call()` so an exited server fails immediately instead of hanging; added 30 s request timeout, 10 s `SIGKILL` fallback, and `pdfjs` `task.destroy()`.
2. **`7795595` — Pre-go-live final-review fixes**
   - **T8 N4 (form PDF retention):** `backend/src/templates/pdf.ts` (`renderRetentionDays`, `purgeOldRenders`), `backend/src/jobs/registry.ts` (`forms.purge_renders`), `backend/src/server.ts` (nightly schedule 02:45 Manila), `backend/test/forms-pdf.test.cjs`.
   - **Director pending-approvals N+1:** `backend/src/templates/lifecycle.ts` (`listPendingVersions`), `backend/src/routes/templates.ts` (`GET /api/templates?include=pending`), `my-pwa/src/pages/admin/templates/Library.tsx` (`prefetched` prop), `my-pwa/src/pages/director/TemplateApprovals.tsx` (1 request instead of ~25), `backend/test/templates-lifecycle.test.cjs`.
   - **Local version URL routing:** `my-pwa/vite.config.ts` (`isAppAddress` matches asset extensions starting with a letter so `/v/1.1` rewrites to `/app.html`).

## Verification
- **Static & build checks:** `backend` `npm run lint`, `check:route-tests` (405/405), `check:scope` (405/405), `docs:architecture -- --check`, `docs:permissions -- --check`; `my-pwa` `npx tsc -b`, `npx eslint .`, `npm run build` (`VITE_API_URL=http://127.0.0.1:5055`) — all exit 0.
- **API tests (fresh UTC Postgres + real Gotenberg at `http://localhost:3300`):**
  - `forms-pdf.test.cjs` + `templates-pinning.test.cjs` + `instructors.test.cjs` (`31d6ccd`): 47/47 pass (65.3 s) + killed-server fault-injection test (~5.4 s restart).
  - `forms-pdf.test.cjs` + `templates-lifecycle.test.cjs` + `jobs.test.cjs` (`7795595`): 68/68 pass (including new `T8 N4` retention test and `GET /api/templates?include=pending` role-scoping test).
- **Playwright E2E (fresh UTC Postgres, newly built `my-pwa/dist`):**
  - `tests/templates.spec.ts` + `tests/templates-drill.spec.ts`: 9/9 pass (2.2 min).
