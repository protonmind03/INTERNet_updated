import { createHash } from "node:crypto";
import type { Express } from "express";
import type { Pool, PoolClient } from "pg";
import { fillTemplate, type FillData } from "../forms-core/fill";
import { logger } from "../services/logger";
import { deletePrivateFile, newStoredFileName, readPrivateFile, savePrivateFile } from "../services/privateFileStore";
import { currentScope, traineeInScope } from "../auth/scope";
import { sees, visibleCampuses } from "./audience";
import { findTemplate, refuse, storedBytes, versionById, type Ctx } from "./lifecycle";

/*
|--------------------------------------------------------------------------
| EXACT PDFs OF THE OFFICIAL FORMS (Plan A, Task 8; design A, D-20)
|--------------------------------------------------------------------------
|
| A trainee's form, filled from the version's own .docx (forms-core, as the
| app fills it), is converted to PDF by Gotenberg (LibreOffice) on the
| private network, so the PDF is the university's file exactly.
|
|   renderPdf(docx)     POST ${GOTENBERG_URL}/forms/libreoffice/convert, 30 s
|   requestRender       POST /api/forms/render {code, version_id, data}: the
|                       trainee's own render of those answers (one row per
|                       trainee, version and sha256 of the answers, the cache
|                       key): done already -> 200 at once; else queued -> 202
|   renderView          GET  /api/forms/render/:id         the owner only (a render
|                       whose job was never queued is queued again)
|   renderFile          GET  /api/forms/render/:id/file    the owner only, when done
|
| STAFF (December 2026): a supervisor or coordinator may ask for a form they
| fill or read about a trainee (STAFF_FORMS: the Internship Evaluation Form,
| FM-AA-INT-13) by naming the trainee (student_id), when the trainee is in
| their scope (a supervisor's own interns, a coordinator's grants). The render
| is the trainee's (keyed by student_id), so it is read the same way, by the
| trainee or by staff who still see them.
|   runRender           the job forms.render_pdf: claims the render (one replica
|                       at a time), fills, converts, stores the PDF, logs it in
|                       form_outputs. A failed conversion is thrown so the queue
|                       tries again (3 retries, growing delay); after the last
|                       one the render is failed. The .docx never depends on it.
|
| Without GOTENBERG_URL (production until the service is made, ruling Q1) the
| route answers 503 PDF_OFF and the app makes its own PDF, as before.
|
*/

type Query = Pick<Pool | PoolClient, "query">;

/** Gotenberg is given this long to convert one form. */
export const RENDER_TIMEOUT_MS = 30_000;
/** The first try and 3 retries. */
export const RENDER_ATTEMPTS = 4;
/** Per trainee: far above real use (a few forms), low enough that a script cannot fill the queue. */
export const RENDER_RATE_PER_MINUTE = 20;
/** The answers of one form, as JSON. */
export const MAX_ANSWERS_BYTES = 64 * 1024;
/** A render still "rendering" this long after its start lost its replica: another may take it. */
const STALE_SECONDS = 120;
/** Default days a finished/failed form PDF render stays in private storage (T8 N4). */
export const DEFAULT_RENDER_RETENTION_DAYS = 7;

/** Days to keep finished/failed form PDF renders before nightly deletion (FORMS_PDF_RETENTION_DAYS, 1–365, default 7). */
export function renderRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const days = Number(env.FORMS_PDF_RETENTION_DAYS);
  if (!Number.isFinite(days) || days < 1) return DEFAULT_RENDER_RETENTION_DAYS;
  return Math.min(365, Math.floor(days));
}

/** The first wait before a failed conversion is tried again (FORMS_PDF_RETRY_DELAY_SECONDS, 10 by default). */
export function retryDelaySeconds(env: NodeJS.ProcessEnv = process.env): number {
  const seconds = Number(env.FORMS_PDF_RETRY_DELAY_SECONDS);
  return Number.isFinite(seconds) && seconds >= 1 ? Math.floor(seconds) : 10;
}

/**
 * A render "retrying" with no try for this long has no retry coming (the queue used up its
 * tries before the claim, review M1): past the last backoff, which is at most 8 times the
 * first wait (pg-boss doubles it, with jitter, for the 3rd retry), and a minute more
 * (round 2, R4: it follows the setting).
 */
export function retryStaleSeconds(env: NodeJS.ProcessEnv = process.env): number {
  return 8 * retryDelaySeconds(env) + 60;
}
/** Unfinished renders a trainee may have at once (review M2): one converter serves everyone. */
export const MAX_UNFINISHED = 2;
/**
 * Items in any one list of answers: a year of days (round 2, R3: FM-17 lists one item per
 * verified day, more than 100 for short shifts or long programmes). The 64 KB and MAX_NODES
 * caps still bound the job.
 */
export const MAX_LIST_ITEMS = 400;
/** Values in the answers in all. */
const MAX_NODES = 20_000;
const MAX_DEPTH = 8;
/**
 * The fill code's version, in the cache key (review N5): bump it when forms-core's
 * fillTemplate changes what it writes, so no PDF of the old fill is served again.
 */
export const RENDER_ENGINE = 1;
const PDF = "application/pdf";

export type RenderStatus = "queued" | "rendering" | "retrying" | "done" | "failed";

type RenderRow = {
  id: number;
  student_id: string;
  version_id: number;
  data_sha256: string;
  data: FillData | null;
  status: RenderStatus;
  attempts: number;
  file_key: string | null;
  created_at: string;
  updated_at: string;
};

export type RenderView = {
  id: number;
  version_id: number;
  status: RenderStatus;
  attempts: number;
  ready: boolean;
  message: string;
};

/** GOTENBERG_URL without a trailing slash; "" when it is not set. */
export function gotenbergUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.GOTENBERG_URL || "").trim().replace(/\/+$/, "");
}

/**
 * The .docx converted to PDF by Gotenberg's LibreOffice route. Throws when the converter
 * is not set up, does not answer within `timeoutMs` (30 s), answers with an error, or
 * sends back something that is not a PDF.
 */
export async function renderPdf(docx: Uint8Array, options: { url?: string; timeoutMs?: number } = {}): Promise<Uint8Array> {
  const url = options.url ?? gotenbergUrl();
  if (!url) throw new Error("The PDF converter is not set up (GOTENBERG_URL).");
  const timeoutMs = options.timeoutMs ?? RENDER_TIMEOUT_MS;
  const form = new FormData();
  form.append("files", new Blob([docx as BlobPart], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }), "form.docx");
  let response: Response;
  try {
    response = await fetch(`${url}/forms/libreoffice/convert`, { method: "POST", body: form, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new Error(`The PDF converter did not answer in time (${Math.round(timeoutMs / 1000)} s).`);
    }
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    throw new Error(`The PDF converter could not be reached (${cause?.code || cause?.message || (error as Error).message}).`);
  }
  if (!response.ok) {
    const text = (await response.text().catch(() => "")).slice(0, 200);
    throw new Error(`The PDF converter answered ${response.status}${text ? `: ${text}` : ""}.`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (Buffer.from(bytes.subarray(0, 5)).toString("latin1") !== "%PDF-") throw new Error("The PDF converter did not send a PDF.");
  return bytes;
}

/* ---------------------------------------------------------------- the answers */

/** JSON with every object's keys in order, so the same answers always hash the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * The cache key's second half: the sha256 of the fill engine's version and the answers,
 * whatever their keys' order. Only for answers checkAnswers passed (its depth is bounded).
 */
export function answersSha256(data: unknown): string {
  return createHash("sha256").update(`fill-engine:${RENDER_ENGINE}\n${canonical(data)}`).digest("hex");
}

/**
 * The answers' shape, walked without recursion (review N3: deep nesting is a 400, never a
 * stack overflow): at most MAX_DEPTH deep, MAX_LIST_ITEMS in any list, MAX_NODES in all.
 */
function checkShape(data: object): void {
  const stack: Array<[unknown, number]> = [[data, 1]];
  let nodes = 0;
  while (stack.length) {
    const [value, depth] = stack.pop()!;
    if (++nodes > MAX_NODES) throw refuse(400, "BAD_ANSWERS", "The form's answers have too many parts.");
    if (!value || typeof value !== "object") continue;
    if (depth > MAX_DEPTH) throw refuse(400, "BAD_ANSWERS", "The form's answers are nested too deeply.");
    const children = Array.isArray(value) ? value : Object.values(value);
    if (Array.isArray(value) && value.length > MAX_LIST_ITEMS) throw refuse(400, "BAD_ANSWERS", `A list in the form's answers has more than ${MAX_LIST_ITEMS} items.`);
    for (const child of children) stack.push([child, depth + 1]);
  }
}

/** The answers as sent: a plain object of JSON values of a bounded shape, at most MAX_ANSWERS_BYTES. */
function checkAnswers(data: unknown): FillData {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw refuse(400, "BAD_ANSWERS", "Send the form's answers as an object.");
  checkShape(data);
  if (Buffer.byteLength(canonical(data)) > MAX_ANSWERS_BYTES) throw refuse(413, "TOO_BIG", "The form's answers are too long to be made into a PDF.");
  return data as FillData;
}

/**
 * A render that will not move on by itself (review M1), so a request or a poll starts it
 * again: failed; "rendering" past STALE_SECONDS (its replica stopped, even on the last
 * try); "retrying" with no try for retryStaleSeconds() (the queue has no retry left).
 */
const STUCK = (t: string) =>
  `(${t}.status = 'failed'
    OR (${t}.status = 'rendering' AND ${t}.started_at < NOW() - make_interval(secs => ${STALE_SECONDS}))
    OR (${t}.status = 'retrying' AND ${t}.updated_at < NOW() - make_interval(secs => ${retryStaleSeconds()})))`;

function idOf(value: unknown): number {
  const id = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : NaN;
}

/* ---------------------------------------------------------------- the trainee's side */

const MESSAGES: Record<RenderStatus, string> = {
  queued: "The PDF is being made.",
  rendering: "The PDF is being made.",
  retrying: "The PDF is taking longer than usual. It will follow.",
  done: "The PDF is ready.",
  failed: "The PDF could not be made just now. The Word file can still be saved.",
};

function view(row: RenderRow): RenderView {
  return { id: row.id, version_id: row.version_id, status: row.status, attempts: row.attempts, ready: row.status === "done", message: MESSAGES[row.status] };
}

/** The forms staff may have made into PDFs about a trainee they see. */
export const STAFF_FORMS = new Set(["FM-AA-INT-13"]);
const STAFF_ROLES = new Set(["supervisor", "coordinator"]);

/** The trainee a render is for: the trainee themself, or one named by staff who see them. */
async function traineeFor(ctx: Ctx, code: string, named: unknown): Promise<string> {
  if (ctx.actor.role === "student") return ctx.actor.id;
  if (!STAFF_ROLES.has(ctx.actor.role) || !STAFF_FORMS.has(code)) throw refuse(403, "FORBIDDEN", "Only a trainee's own forms are made into PDFs here.");
  if (typeof named !== "string" || !named.trim()) throw refuse(400, "BAD_STUDENT", "Name the trainee.");
  // Someone outside the scope is "not found", as one that does not exist.
  if (!(await traineeInScope(ctx.db, ctx.scope ?? currentScope(), named))) throw refuse(404, "NOT_FOUND", "That trainee was not found.");
  const found = (await (ctx.db as unknown as Query).query<{ student_id: string }>(`SELECT student_id FROM students WHERE TRIM(student_id::text) = TRIM($1)`, [named])).rows[0];
  if (!found) throw refuse(404, "NOT_FOUND", "That trainee was not found.");
  return found.student_id;
}

const RENDER_COLUMNS = "id, student_id, version_id, data_sha256, data, status, attempts, file_key, created_at, updated_at";

/**
 * A trainee asks for their filled form as a PDF. The same answers on the same version
 * again: the render kept for them (done: answered at once); a failed one is queued afresh.
 * `send` queues the job (after the row is written; a queue that is down leaves it queued,
 * and asking again queues it again).
 */
export async function requestRender(
  ctx: Ctx,
  body: { code?: unknown; version_id?: unknown; data?: unknown; student_id?: unknown },
  send: (renderId: number) => Promise<unknown>
): Promise<{ render: RenderView; cached: boolean }> {
  if (ctx.actor.role !== "student" && !STAFF_ROLES.has(ctx.actor.role)) throw refuse(403, "FORBIDDEN", "Only a trainee's own forms are made into PDFs here.");
  if (!gotenbergUrl()) throw refuse(503, "PDF_OFF", "PDFs of the official forms are not made on the server here.");
  const db = ctx.db as unknown as Query;
  if (typeof body.code !== "string" || !body.code) throw refuse(400, "BAD_CODE", "Name the form.");
  const studentId = await traineeFor(ctx, body.code, body.student_id);
  const template = await findTemplate(db, body.code);
  // The trainee's campus decides which forms apply to them, whoever asks.
  const trainee = { role: "student", id: studentId } as Ctx["actor"];
  if (!sees(await visibleCampuses(db, trainee), template.campus_id)) throw refuse(404, "NOT_FOUND", "That form template was not found.");
  const versionId = idOf(body.version_id);
  if (Number.isNaN(versionId)) throw refuse(400, "BAD_TEMPLATE_VERSION", "Name the version by its number.");
  // A version of this form that has been in force, with its file: what the app may fill.
  const version = (
    await db.query<{ id: number }>(
      `SELECT v.id FROM form_template_versions v
       WHERE v.id = $1 AND v.template_id = $2 AND v.status IN ('published', 'archived') AND v.published_at IS NOT NULL
         AND v.source_key IS NOT NULL AND v.sha256 IS NOT NULL`,
      [versionId, template.id]
    )
  ).rows[0];
  if (!version) throw refuse(400, "BAD_TEMPLATE_VERSION", `That is not a version of ${body.code} that can be made into a PDF.`);
  const data = checkAnswers(body.data);
  const sha = answersSha256(data);
  // New work for the converter (a new render, or one started again): at most MAX_UNFINISHED
  // per trainee waiting or being made (review M2). The count and the insert are one
  // transaction behind a lock per trainee (round 2, R1), so requests sent at once are
  // counted one after the other. The app makes its own PDF on a 429.
  const client = await ctx.db.connect();
  let row: RenderRow & { created: boolean };
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('form_renders:' || $1::text))`, [studentId]);
    const existing = (
      await client.query<{ id: number; work: boolean }>(
        `SELECT id, COALESCE(${STUCK("r")}, FALSE) AS work FROM form_renders r WHERE student_id = $1 AND version_id = $2 AND data_sha256 = $3`,
        [studentId, version.id, sha]
      )
    ).rows[0];
    if (!existing || existing.work) {
      const unfinished = (
        await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM form_renders r
           WHERE student_id = $1 AND status IN ('queued', 'rendering', 'retrying') AND NOT ${STUCK("r")} AND id IS DISTINCT FROM $2`,
          [studentId, existing?.id ?? null]
        )
      ).rows[0].n;
      if (unfinished >= MAX_UNFINISHED) throw refuse(429, "TOO_MANY", "Your other PDFs are still being made. Try again in a minute.");
    }
    // Asked again: a stuck render starts afresh with these answers and all its tries (a
    // person asked; polls alone never give tries back, round 2 R4).
    row = (
      await client.query<RenderRow & { created: boolean }>(
        `INSERT INTO form_renders (student_id, version_id, data_sha256, data) VALUES ($1, $2, $3, $4)
         ON CONFLICT (student_id, version_id, data_sha256) DO UPDATE SET
           data = CASE WHEN ${STUCK("form_renders")} THEN EXCLUDED.data ELSE form_renders.data END,
           attempts = CASE WHEN ${STUCK("form_renders")} THEN 0 ELSE form_renders.attempts END,
           last_error = CASE WHEN ${STUCK("form_renders")} THEN NULL ELSE form_renders.last_error END,
           updated_at = CASE WHEN ${STUCK("form_renders")} THEN NOW() ELSE form_renders.updated_at END,
           status = CASE WHEN ${STUCK("form_renders")} THEN 'queued' ELSE form_renders.status END
         RETURNING ${RENDER_COLUMNS}, (xmax = 0) AS created`,
        [studentId, version.id, sha, JSON.stringify(data)]
      )
    ).rows[0];
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  if (row.status === "done") return { render: view(row), cached: !row.created };
  // Waiting for its first try (new, started again after a failure or a stop, or its job was never queued):
  // queue it, now that the row is committed. One waiting job per render (the queue's singleton
  // key), so asking twice runs it once.
  if (row.status === "queued") await send(row.id);
  return { render: view(row), cached: false };
}

async function ownRender(ctx: Ctx, id: unknown): Promise<RenderRow> {
  const staff = STAFF_ROLES.has(ctx.actor.role);
  if (ctx.actor.role !== "student" && !staff) throw refuse(403, "FORBIDDEN", "Only a trainee's own forms are made into PDFs here.");
  const renderId = idOf(id);
  const db = ctx.db as unknown as Query;
  const row = Number.isNaN(renderId)
    ? undefined
    : staff
      ? (
          await db.query<RenderRow>(
            `SELECT ${RENDER_COLUMNS.split(", ").map((c) => `r.${c}`).join(", ")} FROM form_renders r
             JOIN form_template_versions v ON v.id = r.version_id JOIN form_templates t ON t.id = v.template_id
             WHERE r.id = $1 AND t.code = ANY($2::text[])`,
            [renderId, [...STAFF_FORMS]]
          )
        ).rows[0]
      : (await db.query<RenderRow>(`SELECT ${RENDER_COLUMNS} FROM form_renders WHERE id = $1 AND student_id = $2`, [renderId, ctx.actor.id])).rows[0];
  // Someone else's (or a trainee staff no longer see) is "not found", as one that does not exist.
  if (!row || (staff && !(await traineeInScope(ctx.db, ctx.scope ?? currentScope(), row.student_id)))) throw refuse(404, "NOT_FOUND", "That PDF was not found.");
  return row;
}

/** A render still waiting for its first try this long is queued again when polled. */
const REQUEUE_SECONDS = 10;

/**
 * The state of the trainee's own render. Queued again (`send`; one waiting job per render,
 * so a job already waiting is not doubled), at most once per window:
 *   - one still waiting for its first try after REQUEUE_SECONDS (its job was never queued:
 *     the queue had not started, or was down);
 *   - one stuck "rendering" or "retrying" (review M1, STUCK; not "failed", which needs the
 *     answers again): started again with the tries it has left, or failed when it has none.
 */
export async function renderView(ctx: Ctx, id: unknown, send?: (renderId: number) => Promise<unknown>): Promise<RenderView> {
  const row = await ownRender(ctx, id);
  if (send && ["queued", "rendering", "retrying"].includes(row.status)) {
    const due = (
      await (ctx.db as unknown as Query).query<RenderRow>(
        // A stuck one keeps the tries it used (the one its replica stopped in counts, as the
        // claim counted it): queued for the next, or failed once none is left, so a render
        // that takes its replica down is not tried for ever (round 2, R4).
        `UPDATE form_renders r SET
           status = CASE WHEN r.status <> 'queued' AND r.attempts >= $3 THEN 'failed' ELSE 'queued' END,
           data = CASE WHEN r.status <> 'queued' AND r.attempts >= $3 THEN NULL ELSE r.data END,
           last_error = CASE WHEN r.status <> 'queued' AND r.attempts >= $3 THEN 'stopped mid-way on its last try' ELSE r.last_error END,
           updated_at = NOW()
         WHERE r.id = $1 AND r.data IS NOT NULL
           AND ((r.status = 'queued' AND r.updated_at < NOW() - make_interval(secs => $2)) OR (r.status <> 'failed' AND ${STUCK("r")}))
         RETURNING ${RENDER_COLUMNS}`,
        [row.id, REQUEUE_SECONDS, RENDER_ATTEMPTS]
      )
    ).rows[0];
    if (due) {
      if (due.status === "queued") await send(row.id);
      return view(due);
    }
  }
  return view(row);
}

/** The trainee's own PDF, once made. */
export async function renderFile(ctx: Ctx, id: unknown): Promise<{ bytes: Buffer; fileName: string }> {
  const row = await ownRender(ctx, id);
  if (row.status !== "done" || !row.file_key) throw refuse(409, "NOT_READY", MESSAGES[row.status]);
  const version = await versionById(ctx.db as unknown as Query, row.version_id);
  try {
    const { buffer } = await readPrivateFile(row.file_key);
    return { bytes: buffer, fileName: `${version.code} v${version.version}.pdf` };
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode !== 404) throw error;
    // The stored PDF is gone (review N2): no longer a cache hit. The next request, which
    // carries the answers again, makes it afresh.
    await (ctx.db as unknown as Query).query(
      `UPDATE form_renders SET status = 'failed', file_key = NULL, last_error = 'the stored PDF is missing', updated_at = NOW() WHERE id = $1 AND status = 'done'`,
      [row.id]
    );
    logger.warn({ renderId: row.id }, "a made form PDF is missing from the store");
    throw refuse(409, "NOT_READY", MESSAGES.failed);
  }
}

/* ---------------------------------------------------------------- the job */

/**
 * The job forms.render_pdf. Claims the render (status rendering, one more attempt) only
 * when it is waiting, or when the replica that took it stopped mid-way (STALE_SECONDS),
 * so two replicas never convert one render twice; done, failed or taken: nothing to do.
 * A failure to fill the form (a purged or broken file) fails it at once; a failed
 * conversion or store is thrown, so the queue tries again, and fails it after the last try.
 */
export async function runRender(pool: Pool, id: number, deps: { convert?: (docx: Uint8Array) => Promise<Uint8Array> } = {}): Promise<void> {
  const convert = deps.convert ?? ((docx: Uint8Array) => renderPdf(docx));
  const row = (
    await pool.query<RenderRow>(
      `UPDATE form_renders SET status = 'rendering', attempts = attempts + 1, started_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND data IS NOT NULL
         AND (status IN ('queued', 'retrying') OR (status = 'rendering' AND started_at < NOW() - make_interval(secs => $2)))
       RETURNING ${RENDER_COLUMNS}`,
      [id, STALE_SECONDS]
    )
  ).rows[0];
  if (!row) return;

  const fail = async (error: unknown, final: boolean) => {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    await pool.query(
      `UPDATE form_renders SET status = $2, last_error = $3, data = CASE WHEN $2 = 'failed' THEN NULL ELSE data END, updated_at = NOW()
       WHERE id = $1 AND status = 'rendering'`,
      [id, final ? "failed" : "retrying", message]
    );
    logger.warn({ renderId: id, attempt: row.attempts, final, err: message }, "form PDF not made");
  };

  let version: Awaited<ReturnType<typeof versionById>>;
  let docx: Uint8Array;
  try {
    version = await versionById(pool, row.version_id);
    docx = fillTemplate(await storedBytes(version), row.data ?? {});
  } catch (error) {
    // Trying again cannot help: the file is gone or cannot be filled.
    await fail(error, true);
    return;
  }

  try {
    const pdf = await convert(docx);
    const key = newStoredFileName("form.pdf");
    await savePrivateFile({ buffer: Buffer.from(pdf), mimetype: PDF, originalname: key, size: pdf.byteLength } as Express.Multer.File, key);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const done = await client.query(
        `UPDATE form_renders SET status = 'done', file_key = $2, data = NULL, last_error = NULL, updated_at = NOW() WHERE id = $1 AND status = 'rendering'`,
        [id, key]
      );
      if (done.rowCount) {
        await client.query(`INSERT INTO form_outputs (student_id, version_id, sha256, format) VALUES ($1, $2, $3, 'pdf')`, [row.student_id, version.id, version.sha256]);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    await fail(error, row.attempts >= RENDER_ATTEMPTS);
    // Thrown, so the queue tries again (or, after the last try, keeps it with the failed jobs).
    throw error;
  }
}

/* ---------------------------------------------------------------- retention (T8 N4) */

/**
 * Deletes expired finished or failed form PDF renders and their private store files.
 * Permanent audit rows in form_outputs are untouched; a trainee who requests the same
 * answers after expiry simply gets a fresh render. If deleting a file fails for a reason
 * other than "already gone", its row is kept so the next nightly run retries it.
 */
export async function purgeOldRenders(
  pool: Pool,
  options: { retentionDays?: number; batchSize?: number; removeFile?: (key: string) => Promise<void> } = {}
): Promise<{ deleted: number; filesRemoved: number; failed: number }> {
  const days = options.retentionDays ?? renderRetentionDays();
  const limit = Math.max(1, Math.min(500, Math.floor(options.batchSize ?? 200)));
  const removeFile = options.removeFile ?? deletePrivateFile;

  let deleted = 0;
  let filesRemoved = 0;
  let failed = 0;

  // Bounded loop so a large backlog clears cleanly without running forever on repeated errors.
  for (let pass = 0; pass < 25; pass += 1) {
    const expired = (
      await pool.query<{ id: number; file_key: string | null }>(
        `SELECT id, file_key FROM form_renders
          WHERE status IN ('done', 'failed')
            AND updated_at < NOW() - make_interval(days => $1)
          ORDER BY updated_at ASC, id ASC
          LIMIT $2`,
        [days, limit]
      )
    ).rows;
    if (expired.length === 0) break;

    let progressed = false;
    for (const row of expired) {
      if (row.file_key) {
        try {
          await removeFile(row.file_key);
          filesRemoved += 1;
        } catch (error) {
          const code = (error as { code?: string; statusCode?: number }).code;
          const status = (error as { statusCode?: number }).statusCode;
          if (code !== "ENOENT" && status !== 404) {
            failed += 1;
            logger.warn({ renderId: row.id, fileKey: row.file_key, err: error }, "expired form PDF could not be deleted; will retry");
            continue;
          }
        }
      }
      // Guarded delete: never remove a row that was re-queued concurrently after a failure.
      const removed = await pool.query(
        `DELETE FROM form_renders
          WHERE id = $1
            AND status IN ('done', 'failed')
            AND updated_at < NOW() - make_interval(days => $2)`,
        [row.id, days]
      );
      if (removed.rowCount) {
        deleted += 1;
        progressed = true;
      }
    }
    if (!progressed || expired.length < limit) break;
  }

  return { deleted, filesRemoved, failed };
}
