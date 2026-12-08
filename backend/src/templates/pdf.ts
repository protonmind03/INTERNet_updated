import { createHash } from "node:crypto";
import type { Express } from "express";
import type { Pool, PoolClient } from "pg";
import { fillTemplate, type FillData } from "../forms-core/fill";
import { logger } from "../services/logger";
import { newStoredFileName, readPrivateFile, savePrivateFile } from "../services/privateFileStore";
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
const MAX_DEPTH = 8;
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

/** The cache key's second half: the sha256 of the answers, whatever their keys' order. */
export function answersSha256(data: unknown): string {
  return createHash("sha256").update(canonical(data)).digest("hex");
}

function depthOf(value: unknown): number {
  if (Array.isArray(value)) return 1 + Math.max(0, ...value.map(depthOf));
  if (value && typeof value === "object") return 1 + Math.max(0, ...Object.values(value).map(depthOf));
  return 0;
}

/** The answers as sent: a plain object of JSON values, at most MAX_ANSWERS_BYTES and MAX_DEPTH deep. */
function checkAnswers(data: unknown): FillData {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw refuse(400, "BAD_ANSWERS", "Send the form's answers as an object.");
  if (Buffer.byteLength(canonical(data)) > MAX_ANSWERS_BYTES) throw refuse(413, "TOO_BIG", "The form's answers are too long to be made into a PDF.");
  if (depthOf(data) > MAX_DEPTH) throw refuse(400, "BAD_ANSWERS", "The form's answers are nested too deeply.");
  return data as FillData;
}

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

const RENDER_COLUMNS = "id, student_id, version_id, data_sha256, data, status, attempts, file_key, created_at, updated_at";

/**
 * A trainee asks for their filled form as a PDF. The same answers on the same version
 * again: the render kept for them (done: answered at once); a failed one is queued afresh.
 * `send` queues the job (after the row is written; a queue that is down leaves it queued,
 * and asking again queues it again).
 */
export async function requestRender(
  ctx: Ctx,
  body: { code?: unknown; version_id?: unknown; data?: unknown },
  send: (renderId: number) => Promise<unknown>
): Promise<{ render: RenderView; cached: boolean }> {
  if (ctx.actor.role !== "student") throw refuse(403, "FORBIDDEN", "Only a trainee's own forms are made into PDFs here.");
  if (!gotenbergUrl()) throw refuse(503, "PDF_OFF", "PDFs of the official forms are not made on the server here.");
  const db = ctx.db as unknown as Query;
  if (typeof body.code !== "string" || !body.code) throw refuse(400, "BAD_CODE", "Name the form.");
  const template = await findTemplate(db, body.code);
  if (!sees(await visibleCampuses(db, ctx.actor, ctx.scope), template.campus_id)) throw refuse(404, "NOT_FOUND", "That form template was not found.");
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
  const row = (
    await db.query<RenderRow & { created: boolean; requeued: boolean }>(
      `INSERT INTO form_renders (student_id, version_id, data_sha256, data) VALUES ($1, $2, $3, $4)
       ON CONFLICT (student_id, version_id, data_sha256) DO UPDATE SET
         data = CASE WHEN form_renders.status = 'failed' THEN EXCLUDED.data ELSE form_renders.data END,
         attempts = CASE WHEN form_renders.status = 'failed' THEN 0 ELSE form_renders.attempts END,
         last_error = CASE WHEN form_renders.status = 'failed' THEN NULL ELSE form_renders.last_error END,
         status = CASE WHEN form_renders.status = 'failed' THEN 'queued' ELSE form_renders.status END,
         updated_at = CASE WHEN form_renders.status = 'failed' THEN NOW() ELSE form_renders.updated_at END
       RETURNING ${RENDER_COLUMNS}, (xmax = 0) AS created`,
      [ctx.actor.id, version.id, answersSha256(data), JSON.stringify(data)]
    )
  ).rows[0];
  if (row.status === "done") return { render: view(row), cached: !row.created };
  // Waiting for its first try (new, asked again after a failure, or its job was never queued): queue it.
  // One waiting job per render (the queue's singleton key), so asking twice runs it once.
  if (row.status === "queued") await send(row.id);
  return { render: view(row), cached: false };
}

async function ownRender(ctx: Ctx, id: unknown): Promise<RenderRow> {
  if (ctx.actor.role !== "student") throw refuse(403, "FORBIDDEN", "Only a trainee's own forms are made into PDFs here.");
  const renderId = idOf(id);
  const row = Number.isNaN(renderId)
    ? undefined
    : (
        await (ctx.db as unknown as Query).query<RenderRow>(`SELECT ${RENDER_COLUMNS} FROM form_renders WHERE id = $1 AND student_id = $2`, [
          renderId,
          ctx.actor.id,
        ])
      ).rows[0];
  // Someone else's is "not found", as one that does not exist.
  if (!row) throw refuse(404, "NOT_FOUND", "That PDF was not found.");
  return row;
}

/** A render still waiting for its first try this long is queued again when polled. */
const REQUEUE_SECONDS = 10;

/**
 * The state of the trainee's own render. One still waiting for its first try after
 * REQUEUE_SECONDS (its job was never queued: the queue had not started, or was down) is
 * queued again (`send`; one waiting job per render, so a job already waiting is not doubled).
 */
export async function renderView(ctx: Ctx, id: unknown, send?: (renderId: number) => Promise<unknown>): Promise<RenderView> {
  const row = await ownRender(ctx, id);
  if (send && row.status === "queued") {
    const due = await (ctx.db as unknown as Query).query(
      `UPDATE form_renders SET updated_at = NOW() WHERE id = $1 AND status = 'queued' AND updated_at < NOW() - make_interval(secs => $2)`,
      [row.id, REQUEUE_SECONDS]
    );
    if (due.rowCount) await send(row.id);
  }
  return view(row);
}

/** The trainee's own PDF, once made. */
export async function renderFile(ctx: Ctx, id: unknown): Promise<{ bytes: Buffer; fileName: string }> {
  const row = await ownRender(ctx, id);
  if (row.status !== "done" || !row.file_key) throw refuse(409, "NOT_READY", MESSAGES[row.status]);
  const version = await versionById(ctx.db as unknown as Query, row.version_id);
  const { buffer } = await readPrivateFile(row.file_key);
  return { bytes: buffer, fileName: `${version.code} v${version.version}.pdf` };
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
