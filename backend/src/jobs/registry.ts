/*
| Every background job the server knows by name. Workstreams add their names
| here (exports, notification fan-out, imports, template purge) and register a
| worker for each in server.ts. 'test.echo' exists only for the job tests and
| only runs when ALLOW_TEST_WRITES=true.
|
|   templates.publish_due   every minute: approved form template versions whose
|                           effective date has come are published (Plan A Task 4,
|                           templates/lifecycle.ts publishDue)
*/
export type JobName = "test.echo" | "test.echo_standard" | "templates.publish_due";

export const JOB_NAMES: readonly JobName[] = ["test.echo", "test.echo_standard", "templates.publish_due"];

/** The dead-letter queue of a job: where it lands once every retry has failed. */
export function deadLetterName(name: JobName): string {
  return `${name}.dead`;
}
