# Plan A final review: form template lifecycle (b9f2bf2..2326e10)

Reviewed across Plan A Tasks 1–10 (`b9f2bf2..2326e10`), the Task 1–10 reports/reviews in `.superpowers/sdd/A-form-template-lifecycle/progress.md`, the conformance and drill evidence (`docs/launch/evidence/A/conformance.md`, `drill.md`), CI run `48003737355`, and the parked items list.

## Strengths
- **Strict upload boundary (`templates/guard.ts`).** Rejects macro content types, `vbaProject.bin`, OLE/ActiveX, external links/templates, `altChunk`, DTD/ENTITY, SVG scripts, zip bombs, path traversal, and oversize files. All 18 harmful samples were refused cleanly through the UI in the Task 10 drill with zero DB rows or files written.
- **Enforced maker-checker lifecycle (`templates/lifecycle.ts`, migrations 100–102).** Uploader never approves their own chain; Director approves with exact typed text `PUBLISH <code> v<version>` + reason ≥ 10 chars; admin fallback is allowed only when no active Director exists (`approval_fallback = true`, blocked on seeded versions and accounts created by/after the uploader); concurrent publish is serialized by partial unique index (409 on loser).
- **Safe backups, retention, and pinning.** Encrypted backups with versioned keys and verified-before-purge guard (`templates/backup.ts`, `retention.ts`); 8 submission tables pinned by DB trigger with 30-day superseded offline grace (`templates/pinning.ts`); Gotenberg PDF rendering with 30 s timeout, 4-attempt backoff, per-trainee concurrency/rate caps, and `.docx` / jsPDF fallback (`templates/pdf.ts`).
- **Verification depth.** Migration round-trip `099↔102` produces an identical 8,659-line schema; full API suite 935/935 with real Gotenberg; full E2E suite 171/171 on a fresh UTC DB; drill 5/5 twice on fresh and used DBs.

## Review Focus items
1. **`.docm` content type in a `.docx` rejected:** PASS (`templates-guard.test.cjs` + `templates-drill.spec.ts` drill 1).
2. **Concurrent publish of one template → one published, other 409:** PASS (`templates-lifecycle.test.cjs` + partial unique index in `templates.test.cjs`).
3. **Past effective date publishes immediately, never "scheduled forever":** PASS (`templates-lifecycle.test.cjs` + `templates.spec.ts`).
4. **Offline trainee with cached v1 while v2 publishes still produces v1 and syncs:** PASS (`templates-pinning.test.cjs` + `forms.spec.ts`).
5. **Gotenberg down → `.docx` still served, clear message, job retries:** PARTIAL (API + retries verified in `forms-pdf.test.cjs`; UI wording present in `FormButtons.tsx`, browser converter-down test parked as Task 8 R2).

## Triage of pre-go-live & parked items

### Fixed in this final review (see `final-fix-report.md`, commit `7795595`)
1. **T8 N4 — Stored form PDFs lacked retention/deletion (Must fix before go-live):** `form_renders` files contain trainee data and previously remained in private storage indefinitely. **Fixed:** added `purgeOldRenders()` (`FORMS_PDF_RETENTION_DAYS`, default 7, range 1–365) and nightly job `forms.purge_renders` (02:45 Manila), keeping permanent `form_outputs` audit rows untouched.
2. **Director pending-approvals N+1 (Must fix before Director's first production use):** `/director/templates` fired ~25 requests on load (23 per-template version fetches + duplicate `/api/templates`). **Fixed:** added `GET /api/templates?include=pending` (admin/Director only) and prefetched `LibraryList`, reducing page load to **1 request**.
3. **Local dev/preview version URLs (`my-pwa/vite.config.ts:72`):** `isAppAddress()` treated numeric suffixes like `/director/templates/FM-AA-INT-15/v/1.1` as static files in `vite dev`/`vite preview`. **Fixed:** require asset extensions to start with a letter (`/\.[a-z][a-z0-9]*$/i`).
4. **CI run `48003737355` backend timeout (fixed in `31d6ccd`):** Gotenberg's health check passed in CI; `forms-pdf.test.cjs` hung in `stopServer()` on an already-exited child (plus PID-derived port overlap across `instructors.test.cjs`, `forms-pdf.test.cjs`, and `templates-pinning.test.cjs`). Fixed all three to use OS-assigned free ports, fail fast on dead server, `SIGKILL` fallback, 30 s fetch timeout, and `pdfjs` `task.destroy()`.

### Deferred (acceptable for beta / post-go-live)
- **No edit-version UI screen** (`POST .../edit` exists; upload wizard covers changes); **instructors have banner only** (no dedicated Form notices page).
- **Duplicated acknowledgement-count SQL** in `lifecycle.ts` and `notify.ts` (functionally identical; refactor into one SQL view/function later).
- **Rollback dialog minor UX** (no retry button on diff-load error; `blocked` flag not cleared after `FIELDS_IN_USE` 422 before reload).
- **Task 8 parked items:** readiness probe does not wait for pg-boss (pre-existing); browser test for converter-down path (R2); offline "PDF made when back online" flow; Q1/Q2 minor queue refinements.
- **Task 1–7 low-severity minors:** SVG `<!ENTITY` mixed-quote regex (SVG never served raw), `on*=`/`javascript:` fail-safe false positives, startup reading 24 seed files (~13 MB), abandoned-draft holds (T7 M5), send-failure cap / concurrency refinements (T6 M6).
- **PR-002 new form codes** (adding a brand-new FM code still needs a migration) and **PR-071 campus signatory settings** (waiting on campus signatory fields).
- **Post-go-live cleanup** (after production has a published version of every generated form): delete `my-pwa/src/pages/student/forms/formPdf.ts`, `my-pwa/src/lib/psuForms.ts`, and `backend/test/form-revisions.test.cjs`.

## Go-live & release notes for the user
- A published form applies only to **new** submissions; older records keep the built-in app layout (e.g., an FM-20 started before approval stays on the app layout for the term; FM-19 switches on the next weekly report).
- Faculty granted scope after a publish are not notified retroactively (ruling M11).
- Production currently has **no OJT Director account**: seeded versions cannot be approved under admin fallback (only the Director can approve seeds).
- A scheduled version cannot be cancelled by its uploader (N4); rollback to a seed version is refused (N5).
- Supervisors need a position + e-signature before FM-13; a trainee with no program has no campus-coordinator requirement.
- Open the 10 converted `.docx` seed files in Microsoft Word and visually inspect them before Director approval.
- Backup encryption keys (`TEMPLATE_BACKUP_KEYS`): never delete an old key until every current backup copy shows the new key with `check_ok = true`.
- **User infra steps still pending on Railway:** Gotenberg service (`GOTENBERG_URL=http://gotenberg.railway.internal:3000`, `.railway/railway.ts`), R2 template backup bucket (`R2_TEMPLATE_BACKUP_BUCKET`, `TEMPLATE_BACKUP_KEYS`), `PRIVACY_CONSENT_REQUIRED` and `PHOTO_RETENTION_DAYS` on production, and moving `backend/backups/*.dump` off the PC.
