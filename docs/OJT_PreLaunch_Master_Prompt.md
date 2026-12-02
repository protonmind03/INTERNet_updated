# MASTER PROMPT — PSU OJT PWA: Pre-Launch Hardening, Role Re-Architecture, Document Lifecycle & Filter System

> Paste this whole file into Claude Code at the project root. Put the updated OJT Process `.docx` files in `/docs/ojt-processes/` first (or tell Claude the real path).

---

## 0. MISSION

You are the lead engineer, QA architect and product analyst for the **Pangasinan State University (PSU) OJT/Internship System**, a Progressive Web App that launches **next semester**, starting with a **beta in the Lingayen campus**, then rolling out to all campuses.

Your job in this session is to take the system from "works" to **"launch-ready"**:

1. Audit and test everything that exists, then fix what is broken.
2. Build the **Form Template Lifecycle** (versioning, archive, backup, notifications).
3. Re-architect **user roles** into a strict six-level hierarchy with scoped data access.
4. Build one **unified, role-scoped filter engine** and apply it to every feature. The OJT Director has stated that **all filter features in the system must be resolved**, so this is a hard requirement.
5. Give the **System Administrator** the tooling to survive a real beta: errors, bulk operations, load, recovery.
6. Prove it all with **evidence** (tests, load results, PWA audits), not claims.

Work autonomously, but follow the gates in Section 3. Do not skip them.

---

## 1. SKILLS, PLUGINS & TOOLS — LOAD THEM FIRST

Before writing any code:

1. **Discover what is installed.** Run `ListSkills`, `ListPlugins` and `ListConnectors` (load them via `ToolSearch` if deferred). Also try `SearchSkills`. Write the discovered list to `docs/launch/00-capabilities.md`.
2. **Invoke, don't just mention.** Use the `Skill` tool to load each applicable skill *at the moment its phase starts*.
   - `/hallmark`: if installed, use it as the quality and polish pass on every deliverable. If it is not installed, say so in `00-capabilities.md` and continue. **Do not invent or simulate a skill that is not there.**
   - `superpowers:using-superpowers` (first), `superpowers:brainstorming` (before each new feature design), `superpowers:writing-plans`, `superpowers:test-driven-development`, `superpowers:subagent-driven-development` and `superpowers:dispatching-parallel-agents` (independent workstreams), `superpowers:systematic-debugging` (every failure), `superpowers:requesting-code-review` (after each phase), `superpowers:verification-before-completion` (before every "done"), `superpowers:using-git-worktrees` (isolate workstreams), `superpowers:finishing-a-development-branch`.
   - `frontend-design` for every screen you add or change. PSU-branded, mobile-first and not generic.
   - `docx` for reading the OJT Process documents and for any `.docx` generation or validation. `xlsx` and `pdf` for exports and reports. `dataviz` for admin and coordinator dashboards.
   - Browser skills (`chrome-browser`, `built-in-browser`) with the Chrome tools to drive the real UI during QA, capture console and network errors, and record GIFs of key flows.
   - Any other installed skill that applies (security review, webapp-testing, accessibility, database, PWA). Use it if it fits.
3. **Parallelize with subagents.** Use `Agent` (`Explore` for read-only sweeps, `Plan` for design, `general-purpose` for workstreams). Run independent workstreams concurrently in separate git worktrees. Give each subagent a self-contained brief and require **evidence** in its report.
4. Track all work with `TaskCreate` and `TaskUpdate`. The last task of every phase is verification.

---

## 2. GROUND RULES

- **Read before you write.** Map the codebase first (stack, routes, DB schema, auth, service worker, jobs, tests). Do not assume the stack. Detect it and record it.
- **Source of truth for process rules** is the `.docx` files in `/docs/ojt-processes/`. Extract with the `docx` skill into `docs/launch/01-process-requirements.md`. Every business rule (hours required, form flow, who signs what, deadlines) gets an ID like `PR-014`, and every test must trace back to those IDs.
- **Never break existing data.** Every schema change ships as a reversible migration with a tested rollback. Use a copy of the data, not production.
- **Server-side enforcement.** Authorization and filter scoping must be enforced on the API and DB query layer. Hiding a button in the UI is never a control.
- **No fabricated results.** If you didn't run it, don't say it passed. Report real command output.
- **Privacy.** Student, supervisor and company data falls under the Philippine Data Privacy Act (RA 10173). Apply data minimization, consent capture, access logging and retention rules.
- **Accessibility and low-end reality.** Target WCAG 2.2 AA, low-end Android phones, and slow or intermittent connections typical of internship sites.
- **Ask at most 5 questions up front** (use `AskUserQuestion`). For everything else, choose a sensible default, record it in `docs/launch/decisions.md`, and keep going. Likely questions: stack or hosting constraints, email/SMS provider, existing role names in the DB, the real path of the docs, and whether the Director wants the approval step in 3.1 mandatory.

---

## 3. PHASED EXECUTION (GATES)

Each phase ends with a gate. Do not advance until the gate evidence exists in `docs/launch/`.

### PHASE 1: Recon, Audit & Baseline
- Map architecture, data model, routes, roles and permissions as they exist today. Produce an ERD and a feature inventory.
- Run the existing tests, linters, type-checks and build. Record the baseline.
- Run a **full-system smoke audit** with the browser tools: log in as every existing role and click through every screen. Capture console errors, failed network calls, broken links and dead buttons.
- Audit **every existing filter, search and sort** in the system. List what each one does, what is missing and what is broken (see Section 6).
- Audit the PWA: manifest, service worker, offline behavior, install prompt, update flow, push, cache strategy. Run Lighthouse.
- **Gate 1:** `01-audit-report.md` with severity-ranked findings (Blocker / Major / Minor), reproduction steps and a fix plan.

### PHASE 2: Design (brainstorm → plan)
- Invoke `superpowers:brainstorming`, then `superpowers:writing-plans`.
- Produce short design docs for: Form Template Lifecycle, Role & Scope model, Org Structure (Company → Department → Supervisor → Trainee), Unified Filter Engine, Admin Operations.
- **Gate 2:** plans written, with data models, API contracts, permission matrix, migration plan and test plan per feature.

### PHASE 3: Build (TDD, parallel workstreams)
Workstreams A to E (Sections 4 to 8) run in parallel worktrees. Write the failing test first, then the code. Request code review after each workstream.

### PHASE 4: Pre-Launch Verification (Section 9)
Full regression, role-based E2E, load test, security checks, backup and restore drill, PWA audit, UAT scripts.

### PHASE 5: Release Readiness
- `superpowers:verification-before-completion` on everything.
- `/hallmark` pass if available.
- **Go / No-Go report** (Section 10).

---

## 4. WORKSTREAM A: FORM TEMPLATE LIFECYCLE ("Document Revisions" concern of the OJT Director)

**Problem:** PSU releases new form formats often. The Director is worried about revisions slipping through. She wants the admin to **update documents inside the system** or **upload new `.docx` forms with extreme caution**.

### A1. Template Library (Admin Portal)
- Every OJT form (e.g. endorsement letter, MOA, DTR, weekly report, evaluation form, certificate of completion; derive the real list from the `.docx` files) is a **Form Template** with a **version history**.
- Each version stores: `template_id`, `version` (semantic, e.g. 2.1), `status`, `source .docx` (immutable blob), `sha256`, `uploaded_by`, `uploaded_at`, `effective_date`, `change_summary`, `field_schema` (the placeholders and fields), and `supersedes_version`.
- **Status machine:** `Draft → Pending Approval → Published → Archived → Purged (backup retained)`. Only one `Published` version per template at a time.

### A2. Two ways to change a form
1. **In-system edit.** Admin edits template content and field definitions in the portal (rich editor over the field schema and layout). Every save creates a new `Draft` version, never an overwrite.
2. **Upload new `.docx`.** Guarded upload pipeline (A3).

### A3. "Extreme caution" upload pipeline (all steps mandatory)
1. Validate by **magic bytes and MIME**, not just the extension. Accept `.docx` only. **Reject** `.docm`, macros, `vbaProject.bin`, embedded OLE objects, external links and remote templates.
2. Size limit, zip-bomb protection, filename sanitization, and virus scan (ClamAV or equivalent). Store outside the web root with randomized keys.
3. Parse placeholders and fields, then run a **structural diff against the current Published version**: fields added, removed, renamed, and layout changes. Show it to the admin as a readable change report.
4. **Block publish** if a removed or renamed field is used by existing records or by an automation, unless the admin supplies an explicit field-mapping.
5. Render a **preview** (PDF/HTML) and sample-fill it with test data so the admin sees the real output.
6. **Two-person approval** (maker-checker): the uploader cannot approve their own upload. Approver is a second Super Admin or the OJT Director (configurable). Requires a typed confirmation and a reason.
7. Set an **effective date** and support **scheduled publish**.
8. Everything written to an **append-only audit log**.
9. **One-click rollback** to the previous version (itself audited and notified).

### A4. Archive, auto-delete & backup
- On publish of a new version, the old one becomes `Archived` automatically.
- **Retention is configurable by the System Admin**: default **30 days**, editable in Admin Settings (validate range and require a reason when shortening). Provide a per-template override and a **legal hold** flag that blocks deletion.
- A scheduled job purges archived versions after the retention window. **Purge is only allowed after the backup is verified** (checksum match plus a test restore of the file). If backup verification fails, do not purge. Alert the admin.
- **Backup:** every version (published, archived, purged) is copied to separate backup storage (e.g. object storage with versioning and immutability and/or a second region), encrypted, with a manifest. Build a **"Retrieve from backup"** screen: search by template and version, preview, restore as `Draft` or `Archived`, audited.
- Provide a dry-run mode for the purge job and show "scheduled for deletion on <date>" in the UI.

### A5. Notifications
- When a template is published, rolled back or scheduled, notify **all OJT Coordinators and Subject Instructors in scope** (campus, college, program) via in-app notification, web push, and email.
- The message contains: what changed, the field diff summary, effective date, and a link to the new version.
- Track **acknowledgement** ("I have read this") and show the admin who has not acknowledged. Send reminders.
- **In-flight safety:** trainee submissions already started use the **version they started on** (pin `template_version` on each submission). New submissions use the new version after the effective date. Test this.

### A6. Tests (must exist)
Malicious file uploads rejected; maker-checker enforced; purge blocked when backup fails; retention change audited; restore from backup works; in-flight submission pinning; notification fan-out hits exactly the right recipients.

---

## 5. WORKSTREAM B: ROLE HIERARCHY & ORGANIZATION STRUCTURE

Implement a strict hierarchy with **role level** and **data scope**. Higher levels inherit visibility of the levels below within their scope, but permissions are explicit (no implicit superpowers).

| Lvl | Role | Scope of data |
|---|---|---|
| 1 | Student / Trainee | Own records only |
| 2 | Supervisor (partner company/agency) | Own trainees, own company |
| 3 | Subject Instructor | Own sections/classes |
| 4 | OJT Coordinator / Internship Coordinator | Campus, college and program assigned |
| 5 | OJT Director | University-wide or multi-campus (**build the model now, UI later, after all campuses are onboarded**) |
| 6 | System Administrator / Super Admin | System-wide, operational (not academic grading) |

- Build a **permission matrix** (role × resource × action × scope) as data, not scattered `if` statements. Generate a test per cell. Add a negative test per role proving it cannot see out-of-scope data (IDOR tests).
- Add **campus** as a first-class dimension now so multi-campus rollout needs no re-architecture.

### B1. Organization model (proper organization by department, supervisor, company/agency)
```
Campus → College → Program → Section/Class → Trainee
Company/Agency → Branch/Office → Department → Supervisor
Deployment = Trainee ↔ Company ↔ Department ↔ Supervisor (+ dates, schedule, required hours, role/task)
```
- A trainee's **deployment must record the department** they were assigned to. Enforce referential integrity, with no orphaned deployments.
- A supervisor belongs to a company and (optionally) a department.
- Support re-assignment and transfer with history (who supervised whom and when).

### B2. Supervisor profile
**Department and position are fields the supervisor declares, but optional at registration.** The supervisor can finish later. Show a **profile completeness meter**, a gentle reminder banner, and block only the actions that truly require the missing info (e.g. signing the final evaluation requires position).

Evaluate and implement the following (mark each Required / Optional-Deferred / Coordinator-Verified), and tell me in the report which you recommend dropping or changing:

- **Identity & contact:** full name, official email, mobile number, alternate contact, preferred communication channel.
- **Employment:** company/agency, branch/office, **department**, **position/designation**, employee ID, years in company, years in current position, employment status.
- **Authority & credentials:** authority to sign DTR and evaluations (yes/no, with proof of authorization or designation letter), professional license (e.g. PRC number, where applicable), highest educational attainment, areas of expertise (used for matching trainees).
- **Supervision capacity:** max trainees they can handle, current count, work schedule and shift, availability for site visits, work arrangement (onsite/hybrid/remote).
- **Verification & compliance:** e-signature specimen, valid ID upload, data-privacy consent, orientation or briefing attended (date), MOA reference, **Coordinator verification status** (Unverified / Verified / Suspended).
- **Company-level fields to also capture (company profile):** MOA/MOU status with validity dates and expiry alerts, accreditation status, address with geolocation, industry/sector, HR contact, slots per department, working hours, safety/hazard notes, allowances/benefits offered.

### B3. Role-specific home dashboards
Each role gets a purpose-built landing page (actionable items first). Use `frontend-design`. Mobile-first.

---

## 6. WORKSTREAM C: THE UNIFIED FILTER SYSTEM (DIRECTOR'S HARD REQUIREMENT)

**Rule:** no feature may ship its own ad-hoc filter. Build **one reusable filter engine** (backend query builder + frontend component) and apply it everywhere.

### C1. Engine requirements
- **Server-side**, parameterized, paginated, sortable. Never filter only in the browser.
- **Role-scoped by default:** the engine ANDs the user's permission scope onto every query, so a filter can never widen access.
- Composable: AND/OR groups, multi-select, ranges, date ranges, "is empty / not empty", text search with typo tolerance.
- **URL-synced** state, so filtered views are shareable and survive refresh.
- **Saved filter presets** (private or shared with team) and **dynamic segments** (re-evaluated when used) vs **static snapshots**.
- **Preview count** before acting ("This will reach 37 trainees"), with an expandable recipient list.
- Exports (xlsx/pdf/csv) **respect the active filter and the user's scope**.
- Indexed columns for every filterable field. Document and test performance on seeded data (p95 < 300 ms at 10k+ trainee records).
- Works offline-tolerant on the PWA (queued, with a clear "showing cached results" state).
- Accessible, keyboard-operable, and usable one-handed on mobile (bottom-sheet filter UI).

### C2. Standard filter dimensions (build once, reuse)
Campus · College · Program (e.g. BSIT) · Year level · Section/Class · School year & term · Subject · **Company/Agency** · **Branch** · **Department** · **Supervisor** · Deployment status (Not yet deployed / Seeking placement / Deployed / On leave / Completed / Dropped / Terminated) · Work arrangement · Hours progress (bands: 0–25 / 25–50 / 50–75 / 75–99 / 100%) · Required-hours remaining · Last activity date · Requirement/document status · Evaluation status and score range · Municipality/location.

### C3. Instructor portal filters
Group by what an OJT subject instructor reaches for daily: my sections, program, company/department/supervisor, hours-progress bands, missing requirements, pending approvals, DTR/journal submission status (late/missing), evaluation status, **at-risk trainees**, last activity, and "needs follow-up". Include quick-chip filters ("Behind schedule", "No journal this week") and saved presets.

### C4. Coordinator portal: filters PER FEATURE (assess every feature, then integrate)
Audit every Coordinator feature and attach the right filters. Minimum expected mapping (extend where you find gaps):

| Feature | Filters that must exist |
|---|---|
| **Announcements** (audience builder) | See C5 |
| Placement / deployment management | Status, company, department, supervisor, program, unplaced, MOA-expiring companies, capacity left |
| DTR / attendance | Date range, late/absent, hours bands, company, supervisor, unapproved entries |
| Journals / weekly reports | Submitted / missing / late, week, section, supervisor-reviewed or not |
| Evaluations | Pending supervisor eval, score bands, failing, section |
| Documents / requirements | Missing, pending review, rejected, expiring, by form and version |
| Companies / agencies | MOA status and expiry, industry, slots available, verified status, municipality |
| Supervisors | Verified/unverified, profile completeness, capacity, department/position missing |
| Messaging | Same audience builder as announcements |
| Concerns / incidents | Severity, status, company, aging |
| Site visits | Scheduled, overdue, company, municipality |
| Reports / analytics / exports | Everything above, applied consistently |

### C5. Announcement audience builder (as specified by the Director, plus suggestions)
Required targets: a **specific trainee** · a **group of trainees in a specific department of an agency** · **all trainees in an agency** (all departments, all programs) · **all trainees in a particular program** (e.g. BSIT) · **all trainees in a particular college** (e.g. College of Computing Sciences) · **all students currently undergoing OJT**.

**Additional groups I may have missed. Evaluate each, implement the valuable ones, and report what you added and what you rejected with reasons:**
- **At-risk / behind:** hours progress below expected pace, missed DTR streak, no journal for N weeks, low or failing evaluation, inactivity for N days. The thresholds must be admin-configurable. Be careful with labeling. Use neutral wording such as "Needs support" in anything a trainee can see, never "incompetent."
- **Not yet deployed / seeking placement**; **recently deployed** (first 2 weeks); **near completion** (≥90% hours); **completed**; **dropped / terminated / on leave**.
- **Pending requirements:** missing documents, unsigned MOA, pending medical/insurance.
- **By supervisor** (all trainees of one supervisor); **by company with expiring MOA**; **by work arrangement**; **by municipality or region**; **by school year/term/batch/section**; **by subject instructor**.
- **Pending evaluation** (supervisors owing evaluations); **supervisors with incomplete profiles** (an audience of supervisors, not trainees).
- **Custom combination + exclusions** ("all BSIT in Company X except those already completed"); **saved segments**; **channels** (in-app, push, email, SMS where available); **schedule send**; **read-receipt tracking**; **preview recipients before sending**; **confirmation for large audiences**.

### C6. Verification of the filter system
A **seeded fixture dataset** (multi-campus, multi-college, multi-program, several companies and departments, trainees in every status) plus **property-based and table-driven tests** proving: each filter returns exactly the expected set; combined filters behave; **scope can never be exceeded** (e.g. a Lingayen coordinator cannot reach another campus); counts match lists; exports match screens.

---

## 7. WORKSTREAM D: SYSTEM ADMINISTRATOR / SUPER ADMIN POWER TOOLS

Goal: the admin can **detect, absorb and recover** during the Lingayen beta. Evaluate each item below, implement the high-value ones, and report what you deferred and why. Assume modest hosting capacity.

**Observability & errors**
- Centralized error tracking and structured logging with correlation IDs. Error dashboard grouped by frequency, affected users, release.
- Health endpoints (liveness/readiness), uptime and dependency checks (DB, storage, email/SMS, queue), a **System Status** page, and alert rules (email/push to the admin).
- Client-side error capture (including service worker failures) with a "Report a problem" button that attaches context (role, route, app version, no sensitive data).

**Bulk operations (safe by design)**
- CSV/XLSX **bulk import** of trainees, supervisors, companies, deployments: **validate → dry-run preview → commit**, with row-level error report, idempotency keys, and **undo/rollback of an entire batch**.
- Bulk actions (assign, reassign, activate/deactivate, reset passwords, send notices) run as **background jobs** with a progress bar, retries with backoff, a dead-letter queue and an admin "retry failed" button.

**Load & resilience**
- Job queue for heavy work (exports, notification fan-out, imports), **rate limiting** per user/IP/endpoint, request timeouts, DB **connection pooling**, caching for read-heavy reference data, pagination everywhere (no unbounded queries), N+1 query detection.
- **Graceful degradation:** read-only mode, **maintenance mode** with a friendly page, **feature flags / kill switches** per module, throttled notification sending, and a **concurrency guard** on peak days (e.g. DTR submission at end of shift, deadline days).
- Capacity notes: document the horizontal scaling and load-balancing plan for the all-campus rollout (stateless app, shared session store, CDN for static assets, DB read replicas), even if only partly implemented now.

**Security & governance**
- MFA for admins, session management (view and revoke sessions), password and lockout policy, IP allow-list option for admin, **"View as user" impersonation** with a visible banner and a full audit trail, role-change approvals, immutable audit log with search and export.
- Data-privacy tools: consent records, data export and deletion requests, access logs, retention policy settings.

**Operations & config center**
- Central settings: academic term and school year, required hours, retention days (A4), at-risk thresholds (C5), notification templates, campus onboarding wizard (to enable new campuses smoothly).
- **Backup & restore dashboard:** schedule, last successful backup, restore test button, and a documented **disaster-recovery runbook** (RPO/RTO targets).
- **Beta feedback loop:** in-app feedback, a triage board, and a release-notes/what's-new banner. Usage analytics (adoption by role, drop-off points, slowest screens).
- Database migration safety, a seed/reset tool for a **staging** environment (disabled in production), and a one-page **admin runbook** (top 15 incidents and how to fix each).

---

## 8. WORKSTREAM E: PWA READINESS

- Valid manifest, maskable icons, install prompt, splash, theme color, and shortcuts for key actions.
- Service worker: versioned caches, a **safe update flow** ("New version available, refresh") that never loses unsaved form data, an offline fallback, and a **background sync queue** for DTR/journal submissions with conflict resolution and clear user feedback.
- Web push for notifications, with permission UX that doesn't nag.
- Performance budget (LCP, INP, CLS targets), image and font optimization, code-splitting. Test on throttled "Slow 4G" and a low-end device profile.
- Lighthouse PWA/performance/accessibility/best-practices ≥ 90 on key screens, with the report saved.

---

## 9. PHASE 4: PRE-LAUNCH VERIFICATION (the "check and test everything" mandate)

Produce evidence under `docs/launch/evidence/` for each item.

1. **Process conformance:** every `PR-xxx` rule from the `.docx` files maps to at least one passing test. Report coverage and any rule that is not yet implemented.
2. **Role E2E suites** (Playwright or equivalent, run in the real browser tools too): one complete journey per role, including a full OJT lifecycle: onboarding → placement → deployment to a department → daily DTR → journals → supervisor evaluation → instructor review → coordinator clearance → completion.
3. **RBAC / scope matrix tests** and IDOR attempts for all six roles, on every API route.
4. **Filter verification** (C6), including performance at scale.
5. **Form lifecycle drills** (A6), including malicious uploads, rollback, backup retrieval and notifications.
6. **Load & stress test** (k6 or similar): model a Lingayen-sized beta, then 5× that. Scenarios: login surge, deadline-day submissions, bulk import, mass announcement. Report p50/p95/p99, error rate and the saturation point. Set pass/fail thresholds up front.
7. **Security review:** OWASP Top 10 pass, dependency audit, secrets scan, file-upload abuse, auth/session, rate-limit checks, headers/CSP, and a privacy checklist (RA 10173).
8. **Backup & restore drill:** actually restore into a clean environment and verify the data. Record the time taken.
9. **Chaos checks:** kill the DB connection, fail the email provider, fill the disk quota, go offline mid-submission. Verify graceful behavior.
10. **Accessibility & device matrix:** axe/WCAG checks, keyboard-only run, screen-reader spot check, and at least 3 mobile profiles plus 2 browsers.
11. **UAT scripts:** plain-language step-by-step scripts per role (Student, Supervisor, Instructor, Coordinator, Admin) that real PSU staff can run during the beta. Include expected results and a sign-off sheet.
12. **Migration & rollback rehearsal** on a copy of the data.

---

## 10. DELIVERABLES

Under `docs/launch/`:
- `00-capabilities.md`: skills, plugins and tools discovered and used.
- `01-process-requirements.md` and `01-audit-report.md`.
- `02-design/`: design docs for each workstream.
- `decisions.md`: assumptions and defaults chosen.
- `evidence/`: test outputs, load results, Lighthouse reports, screenshots/GIFs.
- `UAT/`: per-role scripts.
- `ADMIN-RUNBOOK.md` and `DR-RUNBOOK.md`.
- `GO-NO-GO.md`: final scorecard.

Plus the working code, migrations, seed data and tests, committed in small, reviewable commits on feature branches.

---

## 11. DEFINITION OF DONE

The work is complete only when **all** are true, with evidence:

- [ ] Zero open Blocker or Major defects. Minor ones are listed with owners.
- [ ] Six-role hierarchy enforced server-side with a passing permission matrix.
- [ ] Every filter in every portal uses the unified engine, is scope-safe, tested and performant.
- [ ] Form lifecycle works end to end (upload guard, approval, archive, configurable retention, verified backup, restore, notifications, version pinning).
- [ ] Supervisor/company/department/trainee organization is consistent, with deployments always tied to a department.
- [ ] Admin tools cover errors, bulk jobs, maintenance mode, backups and audit.
- [ ] Load, security, PWA, accessibility and backup-restore gates pass their pre-set thresholds.
- [ ] UAT scripts and runbooks are ready for the Lingayen beta.
- [ ] `/hallmark` (if installed) and `superpowers:verification-before-completion` have been run on the final state.

**Final report format:** a short go/no-go summary, a table of gate results with links to evidence, the list of what I should decide (open questions and recommendations), and what is intentionally deferred (e.g. the OJT Director portal UI until multi-campus rollout). Be honest about anything unverified.

**Begin with Phase 1. First action: load skills and discover capabilities (Section 1), then map the codebase.**
