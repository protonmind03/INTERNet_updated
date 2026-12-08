# Plan A drill: the life of a form version

Plan A Task 10, 2026-12-08. Code at `c462a42` (drill spec) on `ui-redesign`.

## Setup

**Where it ran:** the local test stack only.
- Postgres 18 on port 5434 (fresh `initdb`, TZ=UTC, `db:migrate` + `db:seed-demo`).
- The API on 5055, with `TEMPLATE_BACKUP_DIR` (a local encrypted backup store) and `TEMPLATE_BACKUP_KEYS` (a test-only key), as in CI's E2E job.
- The site built with `VITE_API_URL=http://127.0.0.1:5055` and served by `vite preview` on 4173.
- Chromium, driven by Playwright through the real screens.

**What runs it:**
- The spec: `e2e/tests/templates-drill.spec.ts`.
- The server-side steps: `e2e/tests/support/template-drill.cjs`. These are the nightly jobs and the passage of time. The script refuses any database host but this machine's, and refuses `NODE_ENV=production` and any `RAILWAY_ENVIRONMENT*`. It uses the same guard as `publish-form.cjs`.

**Runs:**
- Run 1 (`task10-drill-run1.log`): on a fresh database, with the site built first.
- Run 2 (`task10-drill-run2.log`): straight after, on the **same** database, which shows the drill can be re-run.
- Both: 5/5 tests passed.
- The same spec also ran inside the full E2E run (`task10-e2e-full.log`).

**The form:** FM-AA-INT-15. In the demo data no trainee row uses it, so no field mapping is needed for the rollback.

**The accounts:**
- An administrator and a Director are made for each run with `create-admin.ts` and `create-director.ts`.
- The Director is deactivated as soon as it has rolled back.

**The times:** each time is wall-clock, measured inside the test around each step. Times include the browser's navigation and the server's answer.

## Steps and times

The times are from run 1 (fresh database). Run 2 times are within ±0.2 s of these and are listed in its log.

| # | Step | Who / how | Time (s) | Outcome |
|---|---|---|---|---|
| 0 | A version of FM-AA-INT-15 in force and backed up; accounts made | `publish-form.cjs FM-AA-INT-15 --in-force --back-up`, `create-admin.ts`, `create-director.ts` | 3.89 | v1.0 in force (Rev. 1), with an encrypted copy |
| 1 | Upload each harmful sample through the upload wizard | Admin, Form templates › FM-AA-INT-15 › Upload a new version | 0.67–1.80 each, 14.4 in all | 18/18 refused. See the table below |
| 1a | Nothing stored from a refused file | `template-drill.cjs state` before and after | – | No version row added; the private store's file count unchanged |
| 2 | Upload a clean version (header Rev. 2) and send it for approval | Admin, upload wizard: checks, change report, sample preview, Send for approval | 1.31 | v1.1 waiting for approval. The admin has no Approve or Publish control (D-03) |
| 3 | Publish with the typed text | Director, Form approvals › Review FM-AA-INT-15 v1.1 › Now, `PUBLISH FM-AA-INT-15 v1.1`, reason | 1.29 | v1.1 in force, v1.0 archived |
| 4 | Roll back | Director, FM-AA-INT-15 timeline › Roll back to v1.0, `ROLLBACK FM-AA-INT-15 v1.0`, reason | 1.06 | v1.0 in force again, v1.1 archived |
| 5 | The retention time passes | `template-drill.cjs age FM-AA-INT-15 1.1`: the backup check job runs once, then v1.1's deletion date is set to yesterday (Manila), as `templates-backup.test.cjs` does | 2.49 | v1.1 due 2026-12-07 |
| 6 | Purge dry run | Admin, Form backups › "What the next purge would remove" (axe checked) | 0.90 | "FM-AA-INT-15 v1.1: the file goes". Afterwards v1.1 is still archived and its file is still on disk |
| 7 | Purge | `template-drill.cjs purge`: the nightly `purgeDue` job, once, for real | 1.83 | 1 purged, 0 skipped. v1.1 is `purged`, its primary file is gone from the store, and its backup copy stays |
| 8 | Restore | Admin, Form backups › search FM-AA-INT-15 › "Restore as a draft: FM-AA-INT-15 v1.1", reason | 1.86 | Draft v1.2, with the same sha256 as v1.1 (`6413c46df9c5…`). Its file is back on disk |

**Total for one drill:** about 59 s including the browser start (`5 passed (58.5s)`). The server-side work in steps 2–8 is about 11 s.

**Run 2** went through the same steps on the used database. It uploaded v1.3 (the server numbered it after the v1.1 and v1.2 left by run 1), rolled back to v1.0, purged v1.3 and restored it as draft v1.4 with the same sha256 (`461f819ba655…`). `5 passed (56.8s)`.

## Harmful samples (step 1)

The samples come from `backend/test/fixtures/templates/build-fixtures.cjs` and are built in memory; no harmful file is ever written to disk.

**Each sample passed these checks:**
- The wizard showed "The file was refused".
- Exactly one check said "Failed", with the plain sentence for that reason.
- No check said "Passed". This is Task 9's N2 behaviour, now under test.

| Sample | Failed on | Time (s) |
|---|---|---|
| `.docm` content type in a `.docx` (Review Focus 1) | A Word .docx file | 0.80 |
| macro project `word/vbaProject.bin` | No macros, embedded objects or links to outside files | 0.78 |
| embedded OLE object | same | 0.78 |
| ActiveX control | same | 0.77 |
| external image link (`TargetMode="External"`) | same | 0.78 |
| `attachedTemplate` at `http://` | same | 0.74 |
| `attachedTemplate` on a UNC share | same | 0.77 |
| `w:altChunk` | same | 0.76 |
| customXml carrying a script | same | 0.67 |
| `<!DOCTYPE>` / `<!ENTITY>` (entity expansion) | same | 0.73 |
| SVG picture with `<script>` | same | 0.74 |
| 11 MB file | Within the size limits (10 MB, no hidden bulk) | 1.80 |
| 501 zip entries | same | 0.68 |
| zip bomb (a 1 KB entry expanding to 200 KB) | same | 0.72 |
| entry `../evil.xml` | same | 0.71 |
| hidden zip directory record | A Word .docx file | 0.71 |
| PNG renamed `.docx` | A Word .docx file | 0.72 |
| a clean file named `.docm` | A Word .docx file | 0.73 |

## Not drilled

- **Virus scan:** `TEMPLATE_AV_SCAN` is off. No scanner exists yet (D-05). The fail-closed path is API-tested only.
- **Off-site backup bucket:** the drill's backup store is a local folder. The R2 template backup bucket (`R2_TEMPLATE_BACKUP_BUCKET`) is a user step that has not been done yet (ruling R5). On staging and production, a local store is refused, so the purge keeps every file until the bucket is set.
- **The purge job's own schedule:** the drill calls `purgeDue` directly. That pg-boss schedules it nightly is tested in `templates-backup.test.cjs` ("the purge and backup-verify jobs are known, and the API server schedules them").

## Found while drilling

- **Local only:** `vite preview` and `npm run dev` serve an address whose last segment looks like a file extension, such as `/director/templates/FM-AA-INT-15/v/1.1`, as the landing page instead of the app.
  - Cause: `isAppAddress` in `my-pwa/vite.config.ts:73` treats a path ending in `.1` as a file.
  - Opening a version's review page by its address therefore fails locally. In-app navigation works.
  - Vercel (`vercel.json`: every address that is not a file goes to `/app.html`) and the service worker (`loadPage`) are not affected.
  - The drill reaches the page through the Form approvals list.
