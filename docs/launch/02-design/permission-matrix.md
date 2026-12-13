# Permission matrix (generated)

Written by `npm run docs:permissions` (backend) from `backend/src/auth/permissions.ts`. Do not edit by hand.
Design: `docs/launch/02-design/B-roles-scope-org.md` §5. Tests: `backend/test/permissions.test.cjs` (one per cell).

Scopes: own (the person's own record), supervised (a supervisor's trainees), section (an Instructor's sections),
grant (a coordinator's live role grants), system (everything; for templates, the published library). Anything not listed is none.

## Matrix

| Resource | student | supervisor | instructor | coordinator | director | admin |
|---|---|---|---|---|---|---|
| trainee profile | read, update (own) | read (supervised) | read (section) | read, update (grant) | read (system) | none |
| attendance / DTR | create, read (own) | read, approve (supervised) | read (section) | read, update (grant) | read (system) | none |
| journals, weekly reports | create, read (own) | read, update (supervised) | read, approve (section) | read (grant) | read (system) | none |
| evaluation (FM-13) | read, create (own) | create, sign, read (supervised) | read (section) | read, create (grant); update (system) | update, read (system) | none |
| deployment | read (own) | read (supervised) | read (section) | create, update, read (grant) | read (system) | none |
| company, department | read (own) | read, update (own) | read (section) | create, update, read (grant) | read (system) | none |
| supervisor profile | read (own) | update, read (own) | read (section) | read, verify (grant) | read (system) | none |
| announcement / message | read, send (own) | send (supervised); read (own) | send (section) | send, read (grant) | send (system) | send (system) |
| form template | read (system) | read (system) | read (system); acknowledge (grant) | read (system); acknowledge (grant) | approve, read (system) | create, update, read (system) |
| OJT requirements | none | none | none | create, update (grant) | create, update (system) | none |
| audit log | none | none | none | read (grant) | read (system) | read (system) |
| accounts | none | none | none | create (grant) | create (system) | read, create, update (system) |

## Notes on rules

Additions to the design table (ruled in Plan B Task 3): reads implied by writes; direct messages from a trainee or supervisor to their own supervisor, interns or coordinator; a supervisor reads what is addressed to them; suspending or restoring a supervisor counts as supervisorProfile.verify; the OJT requirements (the Director edits those asked of every program, a shared record). Rows marked "addition" below.

The design table's words map to actions as: note a journal = update; review a journal = approve; override attendance = update;
transfer a deployment = update; upload/draft a template = create/update, publish after approval = update;
all account ops = read, create, update.

| Role | Resource | Action | Scope | Note |
|---|---|---|---|---|
| coordinator | attendance / DTR | update | grant | override |
| supervisor | journals, weekly reports | update | supervised | note |
| instructor | journals, weekly reports | approve | section | review |
| student | evaluation (FM-13) | create | own | addition: a trainee's feedback on their own placement (POST /api/evaluations), one a day |
| supervisor | evaluation (FM-13) | sign | supervised | needs can_sign and position |
| supervisor | evaluation (FM-13) | read | supervised | addition: implied, a role that writes it reads it in the same scope |
| coordinator | evaluation (FM-13) | create | grant | addition: a teacher's rating of a trainee in the grant (POST /api/evaluations) |
| coordinator | evaluation (FM-13) | update | system | addition: revising the one FM-13 form every campus uses (PUT /api/coordinator/evaluation-form); enforced: only a coordinator holding a system grant, a campus coordinator is refused 403 |
| director | evaluation (FM-13) | update | system | addition: revising the one FM-13 form every campus uses (the Director portal's Final evaluation form) |
| coordinator | deployment | update | grant | update and transfer |
| coordinator | deployment | read | grant | addition: implied, a role that writes it reads it in the same scope |
| student | company, department | read | own | own company |
| supervisor | company, department | read | own | own company profile |
| supervisor | company, department | update | own | own company profile |
| instructor | company, department | read | section | companies of the section |
| coordinator | company, department | create | grant | the grant's campus |
| coordinator | company, department | update | grant | the grant's campus |
| coordinator | company, department | read | grant | addition: implied, a role that writes it reads it in the same scope |
| student | supervisor profile | read | own | own supervisor |
| supervisor | supervisor profile | read | own | addition: implied, a role that writes it reads it in the same scope |
| instructor | supervisor profile | read | section | the section's supervisors |
| coordinator | supervisor profile | verify | grant | addition: includes suspending or restoring a supervisor (status PATCH) |
| student | announcement / message | send | own | addition: direct messages to their own supervisor and the coordinators (routes/messages.ts) |
| supervisor | announcement / message | send | supervised | includes direct messages to their interns and the coordinators (addition) |
| supervisor | announcement / message | read | own | addition: what is addressed to them |
| coordinator | announcement / message | read | grant | addition: implied, a role that writes it reads it in the same scope |
| admin | announcement / message | send | system | system notices |
| student | form template | read | system | published |
| supervisor | form template | read | system | published |
| instructor | form template | read | system | published |
| coordinator | form template | read | system | published |
| instructor | form template | acknowledge | grant | design A §9: a new form version, for themself |
| director | form template | approve | system | D-03 |
| director | form template | read | system | addition: implied, a role that writes it reads it in the same scope |
| admin | form template | create | system | upload, draft |
| admin | form template | update | system | draft, publish after approval |
| admin | form template | read | system | addition: implied, a role that writes it reads it in the same scope |
| coordinator | OJT requirements | create | grant | addition: asked of the programs inside the grant (services/requirementScope.ts); every program only with a system grant, or while no system-scope account is active |
| coordinator | OJT requirements | update | grant | addition: one asked only inside the grant; one asked of every program or beyond the grant needs a system grant (403), or the office fallback while no system-scope account is active |
| director | OJT requirements | create | system | addition: the shared records' editor once a Director is active; a new requirement is asked of every program |
| director | OJT requirements | update | system | addition: edits, retires and sets the deliverable of any requirement, every program's included |
| coordinator | accounts | create | grant | students and supervisors |
| director | accounts | create | system | coordinators and instructors |
| admin | accounts | read | system | all account ops |
| admin | accounts | create | system | all account ops |
| admin | accounts | update | system | all account ops |

## Routes

A representative route for every cell the API reaches today, and the routes Plan B adds.

| Route | Cell | For some roles |
|---|---|---|
| `GET /api/students/:studentId/profile` | trainee.read |  |
| `GET /api/students/:studentId/form-prefill` | trainee.read |  |
| `PUT /api/students/:studentId/profile` | trainee.update |  |
| `GET /api/student/:studentId` | trainee.read |  |
| `GET /api/coordinator/students` | trainee.read |  |
| `GET /api/coordinator/students/:studentId/overview` | trainee.read |  |
| `PUT /api/coordinator/students/:studentId` | trainee.update |  |
| `POST /api/coordinator/terms/:id/students` | trainee.update |  |
| `POST /api/coordinator/terms/:id/close` | trainee.update |  |
| `POST /api/coordinator/blocks` | trainee.update |  |
| `PUT /api/coordinator/blocks/:id` | trainee.update |  |
| `POST /api/coordinator/blocks/:id/schedule/preview` | trainee.read |  |
| `PUT /api/coordinator/blocks/:id/schedule` | trainee.update |  |
| `GET /api/instructor/home` | trainee.read |  |
| `GET /api/instructor/trainees` | trainee.read |  |
| `GET /api/instructor/trainees/:studentId` | trainee.read |  |
| `GET /api/instructor/trainees/:studentId/attendance` | attendance.read |  |
| `GET /api/instructor/trainees/:studentId/journals` | journal.read |  |
| `PATCH /api/instructor/journals/:id/review` | journal.approve |  |
| `GET /api/instructor/trainees/:studentId/evaluation` | evaluation.read |  |
| `GET /api/instructor/trainees/:studentId/deployment` | deployment.read |  |
| `GET /api/instructor/companies` | company.read |  |
| `GET /api/instructor/supervisors` | supervisorProfile.read |  |
| `POST /api/instructor/announcements` | announcement.send |  |
| `POST /api/absences` | attendance.create |  |
| `GET /api/attendance/:studentId` | attendance.read |  |
| `GET /api/time-record/:studentId/header` | attendance.read |  |
| `PATCH /api/attendance/:id/status` | attendance.approve | coordinator: attendance.update |
| `PUT /api/journals/student/:studentId/:weekStart` | journal.create |  |
| `GET /api/journals/student/:studentId` | journal.read |  |
| `GET /api/students/:studentId/daily-reports` | journal.read |  |
| `PATCH /api/journals/:id/review` | journal.update |  |
| `GET /api/final-evaluations/:studentId` | evaluation.read |  |
| `PUT /api/final-evaluations/:studentId` | evaluation.sign |  |
| `POST /api/evaluations` | evaluation.create |  |
| `PUT /api/coordinator/evaluation-form` | evaluation.update |  |
| `GET /api/company/:studentId` | deployment.read |  |
| `GET /api/supervisor/:supervisorId/interns` | deployment.read |  |
| `GET /api/coordinator/clearance` | deployment.read |  |
| `POST /api/coordinator/students/:studentId/assign-company` | deployment.create |  |
| `POST /api/coordinator/supervisors/:supervisorId/reassign` | deployment.update |  |
| `GET /api/coordinator/company-choices` | deployment.read |  |
| `GET /api/students/:studentId/geofence` | company.read |  |
| `GET /api/coordinator/companies` | company.read |  |
| `GET /api/coordinator/company-records` | company.read |  |
| `GET /api/coordinator/company-records/:id/page` | company.read |  |
| `POST /api/coordinator/company-records` | company.create |  |
| `POST /api/coordinator/company-records/:id/screenings` | company.update |  |
| `GET /api/coordinator/company-records/:id/moa/history` | company.read |  |
| `GET /api/coordinator/company-records/:id/moa/history/:versionId` | company.read |  |
| `GET /api/coordinator/companies/:id/departments` | company.read |  |
| `POST /api/coordinator/companies/:id/departments` | company.update |  |
| `PUT /api/coordinator/companies/:id/departments/:departmentId` | company.update |  |
| `GET /api/coordinator/companies/:id/branches` | company.read |  |
| `POST /api/coordinator/companies/:id/branches` | company.update |  |
| `GET /api/coordinator/site-visits` | company.read |  |
| `POST /api/coordinator/site-visits` | company.update |  |
| `PUT /api/coordinator/site-visits/:id` | company.update |  |
| `DELETE /api/coordinator/site-visits/:id` | company.update |  |
| `GET /api/coordinator/monitoring-plan` | company.read |  |
| `POST /api/coordinator/monitoring-plan` | company.update |  |
| `PUT /api/coordinator/monitoring-plan/:id` | company.update |  |
| `POST /api/coordinator/monitoring-plan/:id/done` | company.update |  |
| `PUT /api/coordinator/company-requests/:id/decision` | company.create |  |
| `GET /api/supervisors/:supervisorId/profile` | supervisorProfile.read |  |
| `PUT /api/supervisors/:supervisorId/profile` | supervisorProfile.update |  |
| `GET /api/coordinator/supervisors` | supervisorProfile.read |  |
| `GET /api/coordinator/supervisors/:supervisorId/page` | supervisorProfile.read |  |
| `PATCH /api/coordinator/supervisors/:supervisorId/status` | supervisorProfile.verify |  |
| `PATCH /api/coordinator/supervisors/:supervisorId/verification` | supervisorProfile.verify |  |
| `PUT /api/supervisors/:supervisorId/signature` | supervisorProfile.update |  |
| `GET /api/coordinator/people/:role/:id/details` | supervisorProfile.read |  |
| `PUT /api/coordinator/people/:role/:id/details` | supervisorProfile.verify |  |
| `GET /api/messages/recipient/:role/:id` | supervisorProfile.read | supervisor: trainee.read; coordinator: trainee.read |
| `GET /api/announcements` | announcement.read |  |
| `POST /api/messages` | announcement.send |  |
| `GET /api/messages/recipients/options` | announcement.read |  |
| `POST /api/messages/group/preview` | announcement.send |  |
| `POST /api/messages/group/send` | announcement.send |  |
| `GET /api/messages/batches` | announcement.read |  |
| `GET /api/coordinator/announcements` | announcement.read |  |
| `POST /api/coordinator/announcements` | announcement.send |  |
| `PUT /api/admin/notice` | announcement.send |  |
| `POST /api/coordinator/requirements` | requirement.create |  |
| `PUT /api/coordinator/requirements/:id` | requirement.update |  |
| `PUT /api/coordinator/requirements/:id/deliverable` | requirement.update |  |
| `GET /api/templates` | template.read |  |
| `GET /api/templates/:code/versions` | template.read |  |
| `POST /api/templates/:code/versions` | template.create |  |
| `POST /api/templates/:code/versions/:v/edit` | template.create |  |
| `GET /api/templates/:code/versions/:v/diff` | template.read |  |
| `GET /api/templates/:code/versions/:v/preview` | template.read |  |
| `POST /api/templates/:code/versions/:v/submit` | template.update |  |
| `POST /api/templates/:code/versions/:v/approve` | template.approve | admin: template.update |
| `POST /api/templates/:code/versions/:v/reject` | template.approve | admin: template.update |
| `POST /api/templates/:code/versions/:v/schedule` | template.approve | admin: template.update |
| `POST /api/templates/:code/versions/:v/rollback` | template.approve | admin: template.update |
| `GET /api/templates/:code/versions/:v/file` | template.read |  |
| `GET /api/templates/:code/published` | template.read |  |
| `POST /api/templates/:code/versions/:v/outputs` | template.read |  |
| `POST /api/forms/render` | template.read |  |
| `GET /api/forms/render/:id` | template.read |  |
| `GET /api/forms/render/:id/file` | template.read |  |
| `POST /api/templates/:code/versions/:v/restore` | template.create |  |
| `GET /api/templates/backups` | template.update |  |
| `GET /api/templates/settings` | template.update |  |
| `GET /api/templates/purge-preview` | template.update |  |
| `PUT /api/templates/settings` | template.update |  |
| `PUT /api/templates/:code/settings` | template.update |  |
| `POST /api/templates/:code/versions/:v/acknowledge` | template.acknowledge |  |
| `GET /api/templates/notices` | template.acknowledge |  |
| `GET /api/templates/:code/versions/:v/acknowledgements` | template.read |  |
| `GET /api/coordinator/audit` | audit.read |  |
| `GET /api/admin/audit/verify` | audit.read |  |
| `POST /api/coordinator/students` | account.create |  |
| `POST /api/coordinator/supervisors` | account.create |  |
| `POST /api/coordinator/:kind/:id/reset-password` | account.create |  |
| `GET /api/coordinator/instructors/choices` | account.create |  |
| `GET /api/coordinator/instructors` | account.create |  |
| `POST /api/coordinator/instructors` | account.create |  |
| `PUT /api/coordinator/instructors/:id/sections` | account.create |  |
| `GET /api/director/grants` | account.create |  |
| `DELETE /api/director/grants/:id` | account.create |  |
| `GET /api/admin/accounts` | account.read |  |
| `POST /api/admin/accounts` | account.create |  |
| `POST /api/admin/accounts/:role/:id` | account.update |  |
| `GET /api/admin/flags` | account.read |  |
| `PUT /api/admin/flags/:key` | account.update |  |
| `GET /api/admin/security` | account.read |  |
| `PUT /api/admin/security` | account.update |  |
| `DELETE /api/admin/accounts/:kind/:id/sessions/:sid` | account.update |  |
| `POST /api/auth/mfa` | account.read |  |
| `GET /api/me/mfa` | account.read |  |
| `POST /api/me/mfa/enrol` | account.update |  |
| `POST /api/me/mfa/confirm` | account.update |  |
| `GET /api/me/sessions` | account.read |  |
| `DELETE /api/me/sessions/:id` | account.update |  |
| `POST /api/view-as` | trainee.read |  |
| `POST /api/view-as/end` | trainee.read |  |
| `GET /api/admin/errors` | audit.read |  |
| `POST /api/problem-reports` | audit.read |  |
| `GET /api/imports` | account.create |  |
| `GET /api/imports/:id` | account.create |  |
| `POST /api/imports` | account.create |  |
| `POST /api/imports/:id/commit` | account.create |  |
| `POST /api/imports/:id/undo` | account.create |  |
| `POST /api/admin/backups/restore-test` | audit.read |  |
| `GET /api/admin/settings` | account.read |  |
| `PUT /api/admin/settings/:key` | account.update |  |
| `POST /api/admin/campuses/onboard` | account.create |  |
| `GET /api/admin/privacy/requests` | audit.read |  |
| `POST /api/admin/privacy/requests` | audit.read |  |
| `POST /api/admin/privacy/requests/:id/export` | audit.read |  |
| `POST /api/admin/privacy/requests/:id/delete` | account.update |  |
| `POST /api/feedback` | audit.read |  |
| `GET /api/admin/feedback` | audit.read |  |
| `PATCH /api/admin/feedback/:id` | audit.read |  |
| `GET /api/whats-new` | template.read |  |
| `GET /api/q/:registry` | trainee.read |  |
| `GET /api/q/:registry/count` | trainee.read |  |
| `GET /api/q/:registry/options` | trainee.read |  |
| `POST /api/q/:registry/export` | trainee.read |  |
| `GET /api/q/exports/:id/download` | trainee.read |  |
| `GET /api/filter-views` | trainee.read |  |
| `POST /api/filter-views` | trainee.read |  |
| `GET /api/filter-views/:id/apply` | trainee.read |  |
| `PUT /api/filter-views/:id` | trainee.read |  |
| `DELETE /api/filter-views/:id` | trainee.read |  |
| `GET /api/announcements/presets` | announcement.read |  |
| `POST /api/announcements/preview` | announcement.create |  |
| `POST /api/announcements` | announcement.create |  |
| `GET /api/announcements/:id/unread` | announcement.read |  |
| `POST /api/offline/daily-report` | journal.create |  |
| `POST /api/offline/weekly-report` | journal.create |  |
