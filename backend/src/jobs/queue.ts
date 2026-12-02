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
import { isLocalDatabaseUrl } from "../services/db";
import { deadLetterName, type JobName } from "./registry";

let boss: PgBoss | null = null;
const workers = new Map<JobName, { handler: (data: any) => Promise<void>; opts: WorkerOptions }>();

export interface WorkerOptions {
  retryLimit?: number;
  retryDelay?: number;
  retryBackoff?: boolean;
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

async function activate(name: JobName): Promise<void> {
  const entry = workers.get(name);
  if (!entry || !boss) return;
  const { handler, opts } = entry;
  await boss.createQueue(deadLetterName(name));
  // Policy "short": a second job with the same singletonKey is refused while the first still waits.
  await boss.createQueue(name, {
    policy: "short",
    retryLimit: opts.retryLimit ?? 3,
    retryDelay: opts.retryDelay ?? 30,
    retryBackoff: opts.retryBackoff ?? true,
    deadLetter: deadLetterName(name),
  });
  await boss.work<unknown>(name, { pollingIntervalSeconds: 0.5 }, async (jobs) => {
    for (const job of jobs) await handler(job.data);
  });
}

export async function startQueue(connectionString: string): Promise<PgBoss> {
  if (boss) return boss;
  const instance = new PgBoss({
    connectionString,
    max: 4,
    ssl: isLocalDatabaseUrl(connectionString) ? false : { rejectUnauthorized: false },
  });
  instance.on("error", (err) => logger.error({ err }, "job queue error"));
  await instance.start();
  boss = instance;
  for (const name of workers.keys()) await activate(name);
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
    void activate(name).catch((err) => logger.error({ err }, "job worker could not be registered"));
  }
}

export async function enqueue<T extends object>(
  name: JobName,
  data: T,
  opts: EnqueueOptions = {}
): Promise<string> {
  const id = await requireBoss().send(name, data, {
    ...(opts.singletonKey ? { singletonKey: opts.singletonKey } : {}),
    ...(opts.startAfter ? { startAfter: opts.startAfter } : {}),
  });
  // pg-boss answers null when a singleton key already holds a waiting job.
  return id ?? "";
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
