/*
| The job queue: pg-boss on this same Postgres, in its own "pgboss" schema
| (created and migrated by pg-boss itself when it starts, so no migration file).
| It has its own connections (pg-boss's own, max 4), not the API pool, so a
| slow job never holds a connection a request needs. The pool's 15 s statement
| timeout still applies to queries a job handler runs through the API pool: a
| handler that needs longer wraps its queries in withStatementTimeout
| (services/db.ts), which raises the limit for one transaction only.
|
| Where to enqueue: a request handler on a core write path (attendance,
| placement) calls tryEnqueue AFTER its transaction commits, so a queue that is
| down never fails the person's save. enqueue throws, and is for paths where
| failing the request is right (an explicit "export" button).
|
| A job that fails is retried (3 times, with a growing delay) and then copied
| to '<name>.dead' so an administrator can see it.
*/
import PgBoss from "pg-boss";
import { logger } from "../services/logger";
import { buildSsl } from "../services/db";
import { deadLetterName, JOB_NAMES, type JobName } from "./registry";

let boss: PgBoss | null = null;
let state: QueueState = "stopped";
const pending = new Set<Promise<void>>();
const workers = new Map<JobName, { handler: (data: any) => Promise<void>; opts: WorkerOptions }>();

export type QueueState = "starting" | "running" | "failed" | "stopped";

export interface WorkerOptions {
  retryLimit?: number;
  retryDelay?: number;
  retryBackoff?: boolean;
  /** "standard" (default): any number of waiting jobs, and no singletonKey. "short": one waiting job per singletonKey (keyless jobs share one key, so only one waits). */
  policy?: "standard" | "short" | "singleton" | "stately";
  /** How often this worker looks for a job, in seconds (default 2). */
  pollingIntervalSeconds?: number;
  /** A cron expression (UTC): pg-boss sends one job on that schedule (e.g. "* * * * *", every minute). */
  cron?: string;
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

/** For the readiness probe: "starting" until pg-boss is up, "failed" if it could not start. */
export function queueState(): QueueState {
  return state;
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
  if (opts.cron) await instance.schedule(name, opts.cron, {}, { tz: "UTC" });
  await instance.work<unknown>(name, { pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 }, async (jobs) => {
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
  state = "starting";
  try {
    await instance.start();
    for (const name of workers.keys()) await activate(instance, name);
  } catch (error) {
    state = "failed";
    // Do not leave a half-started instance holding connections.
    await instance.stop({ graceful: false, timeout: 2000 }).catch(() => undefined);
    throw error;
  }
  boss = instance;
  state = "running";
  logger.info("job queue started");
  return instance;
}

export async function stopQueue(): Promise<void> {
  if (!boss) return;
  const instance = boss;
  boss = null;
  try {
    await instance.stop({ graceful: true, timeout: 5000 });
  } finally {
    state = "stopped";
  }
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
 * A programmer's mistake, never a run-time failure: a job name the registry does not
 * know, or a singletonKey on a "standard" queue (pg-boss would ignore the key there).
 * Throws, from enqueue and tryEnqueue alike.
 */
function refuseMisuse(name: JobName, opts: EnqueueOptions): void {
  if (!(JOB_NAMES as readonly string[]).includes(name)) {
    throw new Error(`"${name}" is an unknown job: add it to jobs/registry.ts.`);
  }
  if (opts.singletonKey && (workers.get(name)?.opts.policy ?? "standard") === "standard") {
    throw new Error(`"${name}" is a standard queue; singleton keys need a short, singleton or stately queue.`);
  }
}

/**
 * Adds a job. Returns its id. Returns null ONLY when a singletonKey was given and the
 * queue's policy refused a duplicate; in every other case a refusal (a queue that does
 * not exist, for one) throws, so a lost job is never silent. A singletonKey needs a
 * queue whose policy is short, singleton or stately: on a "standard" queue pg-boss
 * would ignore the key, so that is refused here.
 */
export async function enqueue<T extends object>(
  name: JobName,
  data: T,
  opts: EnqueueOptions = {}
): Promise<string | null> {
  const instance = requireBoss();
  refuseMisuse(name, opts);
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

/**
 * enqueue for a request handler that must not fail because the queue is down: when the
 * queue is not running (or the send fails) it logs a warning and returns null. A
 * programmer's mistake (an unknown job, a singletonKey on a standard queue) still
 * throws. Call it after the handler's transaction has committed.
 */
export async function tryEnqueue<T extends object>(
  name: JobName,
  data: T,
  opts: EnqueueOptions = {}
): Promise<string | null> {
  // Misuse throws here, outside the try: only a send that fails at run time is swallowed.
  refuseMisuse(name, opts);
  if (!boss) {
    logger.warn({ job: name, queueState: state }, "job not queued: the queue is not running");
    return null;
  }
  try {
    return await enqueue(name, data, opts);
  } catch (err) {
    logger.warn({ err, job: name }, "job not queued");
    return null;
  }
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
