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
*/
export type JobName = "test.echo" | "test.echo_standard" | "templates.publish_due" | "templates.purge" | "templates.backup_verify";

export const JOB_NAMES: readonly JobName[] = ["test.echo", "test.echo_standard", "templates.publish_due", "templates.purge", "templates.backup_verify"];

/** The dead-letter queue of a job: where it lands once every retry has failed. */
export function deadLetterName(name: JobName): string {
  return `${name}.dead`;
}
