/*
| Every background job the server knows by name. Workstreams add their names
| here (exports, notification fan-out, imports, template purge) and register a
| worker for each in server.ts. 'test.echo' exists only for the job tests and
| only runs when ALLOW_TEST_WRITES=true.
|
|   templates.publish_due   every minute: approved form template versions whose
|                           effective date has come are published (Plan A Task 4,
|                           templates/lifecycle.ts publishDue)
|   templates.purge         daily 02:30 Manila: archived versions past their
|                           deletion date lose their primary file, only after
|                           their backup is verified (Plan A Task 5,
|                           templates/retention.ts purgeDue)
|   templates.backup_verify daily 03:00 Manila: backs up what has no copy and
|                           checks every copy (retention.ts verifyBackups)
|   templates.notify        every 5 minutes, and at once after a publish: faculty
|                           told about new form versions, reminded on the 3rd and
|                           7th day (Plan A Task 6, templates/notify.ts)
|   forms.render_pdf        a trainee's filled form converted to PDF by Gotenberg
|                           (Plan A Task 8, templates/pdf.ts runRender); 3 retries
|                           with a growing delay, one waiting job per render
|   forms.purge_renders     daily 02:45 Manila: expired form PDF renders lose
|                           their private store file and cache row (T8 N4,
|                           templates/pdf.ts purgeOldRenders)
|   accounts.send_otp       emails a system-issued 12-char one-time password
|                           (Plan D Task 5, F-25; outside EMAIL_DAILY_LIMIT)
*/
export type JobName =
  | "test.echo"
  | "test.echo_standard"
  | "templates.publish_due"
  | "templates.purge"
  | "templates.backup_verify"
  | "templates.notify"
  | "forms.render_pdf"
  | "forms.purge_renders"
  | "accounts.send_otp"
  | "imports.commit"
  | "backups.restore_test"
  | "facts.refresh"
  | "export.run"
  | "announcement.send";

export const JOB_NAMES: readonly JobName[] = [
  "test.echo",
  "test.echo_standard",
  "templates.publish_due",
  "templates.purge",
  "templates.backup_verify",
  "templates.notify",
  "forms.render_pdf",
  "forms.purge_renders",
  "accounts.send_otp",
  "imports.commit",
  "backups.restore_test",
  "facts.refresh",
  "export.run",
  "announcement.send",
];

/** The dead-letter queue of a job: where it lands once every retry has failed. */
export function deadLetterName(name: JobName): string {
  return `${name}.dead`;
}
