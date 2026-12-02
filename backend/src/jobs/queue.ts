/*
| The job queue: pg-boss on this same Postgres, in its own "pgboss" schema
| (created and migrated by pg-boss itself when it starts, so no migration file).
| It has its own connections, not the API pool, so a slow job never takes a
| connection a request needs and the pool's 15 s statement timeout does not
| cut a job short.
|
| A job that fails is retried (3 times, with a growing delay) and then copied
| to '<name>.dead' so an administrator can see it.
*/
import PgBoss from "pg-boss";
import { logger } from "../services/logger";
import { buildSsl } from "../services/db";
import { deadLetterName, type JobName } from "./registry";

let boss: PgBoss | null = null;
const pending = new Set<Promise<void>>();
const workers = new Map<JobName, { handler: (data: any) => Promise<void>; opts: WorkerOptions }>();

export interface WorkerOptions {
  retryLimit?: number;
  retryDelay?: number;
  retryBackoff?: boolean;
  /** "standard" (default): any number of waiting jobs. "short": one waiting job per singletonKey (keyless jobs share one key, so only one waits). */
  policy?: "standard" | "short" | "singleton" | "stately";
}

export interface EnqueueOptions {
  singletonKey?: string;
  startAfter?: Date;
}

export interface ListJobsFilter {
  state?: string;
  name?: JobName | string;
  limit?: number;
}

function requireBoss(): PgBoss {
  if (!boss) throw new Error("The job queue has not been started.");
  return boss;
}

export function queueStarted(): boolean {
  return boss !== null;
}

async function activate(instance: PgBoss, name: JobName): Promise<void> {
  const entry = workers.get(name);
  if (!entry) return;
  const { handler, opts } = entry;
  const queueOptions = {
    policy: opts.policy ?? "standard",
    retryLimit: opts.retryLimit ?? 3,
    retryDelay: opts.retryDelay ?? 30,
    retryBackoff: opts.retryBackoff ?? true,
    deadLetter: deadLetterName(name),
  };
  await instance.createQueue(deadLetterName(name));
  await instance.createQueue(name, queueOptions);
  // createQueue leaves an existing queue alone, so a database that ran older code is corrected here.
  await instance.updateQueue(name, queueOptions);
  await instance.work<unknown>(name, { pollingIntervalSeconds: 0.5 }, async (jobs) => {
    for (const job of jobs) await handler(job.data);
  });
}

export async function startQueue(connectionString: string): Promise<PgBoss> {
  if (boss) return boss;
  const instance = new PgBoss({
    connectionString,
    max: 4,
    ssl: buildSsl(connectionString),
  });
  instance.on("error", (err) => logger.error({ err }, "job queue error"));
  await instance.start();
  for (const name of workers.keys()) await activate(instance, name);
  boss = instance;
  logger.info("job queue started");
  return instance;
}

export async function stopQueue(): Promise<void> {
  if (!boss) return;
  const instance = boss;
  boss = null;
  await instance.stop({ graceful: true, timeout: 5000 });
}

/** Declares what runs a job; takes effect now if the queue is started, else when it starts. */
export function registerWorker<T>(
  name: JobName,
  handler: (data: T) => Promise<void>,
  opts: WorkerOptions = {}
): void {
  workers.set(name, { handler, opts });
  if (boss) {
    const instance = boss;
    const job: Promise<void> = activate(instance, name)
      .catch((err) => logger.error({ err }, "job worker could not be registered"))
      .finally(() => pending.delete(job));
    pending.add(job);
  }
}

/**
 * Adds a job. Returns its id. Returns null ONLY when a singletonKey was given and the
 * queue's policy refused a duplicate; in every other case a refusal (a queue that does
 * not exist, for one) throws, so a lost job is never silent.
 */
export async function enqueue<T extends object>(
  name: JobName,
  data: T,
  opts: EnqueueOptions = {}
): Promise<string | null> {
  const instance = requireBoss();
  await Promise.all([...pending]);
  const id = await instance.send(name, data, {
    ...(opts.singletonKey ? { singletonKey: opts.singletonKey } : {}),
    ...(opts.startAfter ? { startAfter: opts.startAfter } : {}),
  });
  if (id === null && !opts.singletonKey) {
    throw new Error(`The job queue refused a job for "${name}" (does the queue exist?).`);
  }
  return id;
}

/** Admin read model: recent jobs, optionally of one state and/or one name. */
export async function listJobs(filter: ListJobsFilter = {}): Promise<
  Array<{ id: string; name: string; state: string; data: unknown; retryCount: number; createdOn: string }>
> {
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 50), 1), 200);
  const result = await requireBoss().getDb().executeSql(
    `SELECT id, name, state, data, retry_count AS "retryCount", created_on AS "createdOn"
       FROM pgboss.job
      WHERE ($1::text IS NULL OR state = $1::pgboss.job_state)
        AND ($2::text IS NULL OR name = $2)
      ORDER BY created_on DESC
      LIMIT $3`,
    [filter.state ?? null, filter.name ?? null, limit]
  );
  return result.rows;
}
