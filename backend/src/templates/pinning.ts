import type { Pool, PoolClient } from "pg";
import { sees, visibleCampuses } from "./audience";
import { findTemplate, refuse, type Ctx } from "./lifecycle";

/*
|--------------------------------------------------------------------------
| PINNING AND FILLING FROM THE LIBRARY (Plan A, Task 7; design A section 8)
|--------------------------------------------------------------------------
|
|   publishedVersion  GET /api/templates/:code/published: the version in force
|                     of a form, what the app fills (its file, revision and
|                     fields), or null. With null the app prints the form with
|                     its own generator, as before the library (ruling P1:
|                     every seeded version waits for the Director's approval).
|                     ?version=<id>: the version a submission is pinned to
|                     instead (review I1: a form started on v1 is filled, shown
|                     and logged as v1 after v2 is in force), if it has been in
|                     force and is not purged; else null (the app's own layout).
|   clientPin         a version the app says a submission was started on (its
|                     cached copy, offline): this form's version in force, or one
|                     superseded in the last PIN_GRACE_DAYS days (review M1), else
|                     400. Only for a row being made.
|   logOutput         POST /api/templates/:code/versions/:v/outputs: a form the
|                     library filled for a trainee, with the version and the
|                     sha256 of the file used (form_outputs). The app's own id
|                     for the entry makes a resend the same row (review M3).
|
| The pin itself is set by the database (migration 101, form_template_pin): on
| insert, the version in force of the table's form, or the client's checked
| version; on update it never changes. So every route that makes a row pins it,
| and nothing can move it afterwards.
|
*/

type Query = Pick<Pool | PoolClient, "query">;

/** The form each submission table's rows are (the same list as migration 101's trigger). */
export const FORM_OF_TABLE = Object.freeze({
  journals: "FM-AA-INT-19",
  daily_reports: "FM-AA-INT-19",
  final_evaluations: "FM-AA-INT-13",
  student_feedback_forms: "FM-AA-INT-20",
  overtime_requests: "FM-AA-INT-18",
  site_visits: "FM-AA-INT-16",
} as const);

export type PublishedVersion = {
  id: number;
  code: string;
  title: string;
  version: string;
  psu_revision: string | null;
  psu_revision_date: string | null;
  sha256: string;
  size_bytes: number | null;
  field_schema: unknown;
  published_at: string;
};

/**
 * How long a superseded version may still be named by the app for a new row: an offline
 * draft started on the version then in force is that recent (review M1).
 */
export const PIN_GRACE_DAYS = 30;

/** A version id as the app sends it (a number, or digits), else NaN. */
function versionIdOf(value: unknown): number {
  const id = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : NaN;
}

/**
 * The version of a form the actor sees, ready to fill (a stored file), or null:
 * without `pinned`, the version in force; with it, that version (the one a submission
 * was started on) if it has been in force and is not purged.
 */
export async function publishedVersion(ctx: Ctx, code: string, pinned?: unknown): Promise<PublishedVersion | null> {
  const db = ctx.db as unknown as Query;
  const pinnedId = pinned === undefined ? null : versionIdOf(pinned);
  if (Number.isNaN(pinnedId)) throw refuse(400, "BAD_TEMPLATE_VERSION", "Name the version by its number.");
  const template = await findTemplate(db, code);
  if (!sees(await visibleCampuses(db, ctx.actor, ctx.scope), template.campus_id)) throw refuse(404, "NOT_FOUND", "That form template was not found.");
  const row = (
    await db.query<PublishedVersion>(
      `SELECT v.id, t.code, t.title, v.version, v.psu_revision, to_char(v.psu_revision_date, 'YYYY-MM-DD') AS psu_revision_date,
              v.sha256, v.size_bytes, v.field_schema, v.published_at
       FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id
       WHERE t.id = $1 AND v.source_key IS NOT NULL AND v.sha256 IS NOT NULL
         AND ${pinnedId === null ? "v.status = 'published'" : "v.id = $2 AND v.status IN ('published', 'archived') AND v.published_at IS NOT NULL"}`,
      pinnedId === null ? [template.id] : [template.id, pinnedId]
    )
  ).rows[0];
  return row ?? null;
}

/**
 * The version a client says a new row of `code` was started on, checked: a whole
 * number naming this form's version in force, or one superseded in the last
 * PIN_GRACE_DAYS days (review M1); never a draft, one awaiting approval, another
 * form's, one that goes into force only later, an older or a purged one. Migration
 * 101's trigger holds the same rule. Absent: null (the database pins the version in force).
 */
export async function clientPin(db: Query, code: string, value: unknown): Promise<number | null> {
  if (value === undefined || value === null || value === "") return null;
  const id = versionIdOf(value);
  if (Number.isNaN(id)) throw refuse(400, "BAD_TEMPLATE_VERSION", "The form version this was started on is not a valid one.");
  const found = (
    await db.query<{ ok: boolean }>(
      `SELECT (v.published_at IS NOT NULL AND v.published_at <= NOW()
               AND (v.status = 'published' OR (v.status = 'archived' AND v.archived_at >= NOW() - make_interval(days => $3)))) AS ok
       FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id
       WHERE v.id = $1 AND t.code = $2`,
      [id, code, PIN_GRACE_DAYS]
    )
  ).rows[0];
  if (!found?.ok) {
    throw refuse(400, "BAD_TEMPLATE_VERSION", `That is not the version of ${code} in use now, nor one replaced in the last ${PIN_GRACE_DAYS} days.`);
  }
  return id;
}

export type FormOutput = { id: number; version_id: number; sha256: string; format: "docx" | "pdf"; generated_at: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Records a form the library filled for a trainee: the version and the sha256 of the file
 * it was filled from. `clientId`, the app's own id for the entry, makes a resend the same
 * row (`created` false).
 */
export async function logOutput(
  ctx: Ctx,
  code: string,
  version: string,
  format: unknown,
  clientId?: unknown
): Promise<{ output: FormOutput; created: boolean }> {
  if (ctx.actor.role !== "student") throw refuse(403, "FORBIDDEN", "Only a trainee's own printed forms are logged here.");
  if (format !== "docx" && format !== "pdf") throw refuse(400, "BAD_FORMAT", "Say whether it was a docx or a pdf.");
  if (clientId !== undefined && clientId !== null && !(typeof clientId === "string" && UUID.test(clientId))) {
    throw refuse(400, "BAD_OUTPUT_ID", "The entry's id is not a valid one.");
  }
  const own = typeof clientId === "string" ? clientId.toLowerCase() : null;
  const db = ctx.db as unknown as Query;
  const template = await findTemplate(db, code);
  if (!sees(await visibleCampuses(db, ctx.actor, ctx.scope), template.campus_id)) throw refuse(404, "NOT_FOUND", "That form template was not found.");
  const row = (
    await db.query<{ id: number; sha256: string | null }>(
      `SELECT v.id, v.sha256 FROM form_template_versions v
       WHERE v.template_id = $1 AND v.version = $2 AND v.published_at IS NOT NULL AND v.status IN ('published', 'archived')`,
      [template.id, version]
    )
  ).rows[0];
  // Only a version that has been in force, and whose file the trainee could have been given.
  if (!row?.sha256) throw refuse(404, "NOT_FOUND", "That version was not found.");
  const made = (
    await db.query<FormOutput>(
      `INSERT INTO form_outputs (student_id, version_id, sha256, format, client_id) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (student_id, client_id) WHERE client_id IS NOT NULL DO NOTHING
       RETURNING id, version_id, sha256, format, generated_at`,
      [ctx.actor.id, row.id, row.sha256, format, own]
    )
  ).rows[0];
  if (made) return { output: made, created: true };
  // Sent before (the app tried again after a lost answer): the row already made.
  const before = (
    await db.query<FormOutput>(
      `SELECT id, version_id, sha256, format, generated_at FROM form_outputs WHERE student_id = $1 AND client_id = $2`,
      [ctx.actor.id, own]
    )
  ).rows[0];
  return { output: before, created: false };
}
