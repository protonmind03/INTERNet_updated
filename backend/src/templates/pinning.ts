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
|   clientPin         a version the app says a submission was started on (its
|                     cached copy, offline): one of this form's versions that has
|                     been in force, else 400. Only for a row being made.
|   logOutput         POST /api/templates/:code/versions/:v/outputs: a form the
|                     library filled for a trainee, with the version and the
|                     sha256 of the file used (form_outputs).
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

/** The version in force of a form the actor sees, ready to fill (a stored file), or null. */
export async function publishedVersion(ctx: Ctx, code: string): Promise<PublishedVersion | null> {
  const db = ctx.db as unknown as Query;
  const template = await findTemplate(db, code);
  if (!sees(await visibleCampuses(db, ctx.actor, ctx.scope), template.campus_id)) throw refuse(404, "NOT_FOUND", "That form template was not found.");
  const row = (
    await db.query<PublishedVersion>(
      `SELECT v.id, t.code, t.title, v.version, v.psu_revision, to_char(v.psu_revision_date, 'YYYY-MM-DD') AS psu_revision_date,
              v.sha256, v.size_bytes, v.field_schema, v.published_at
       FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id
       WHERE t.id = $1 AND v.status = 'published' AND v.source_key IS NOT NULL AND v.sha256 IS NOT NULL`,
      [template.id]
    )
  ).rows[0];
  return row ?? null;
}

/**
 * The version a client says a new row of `code` was started on, checked: a whole
 * number naming a version of this form that has been in force (published, or archived
 * after it was), never a draft, one awaiting approval, another form's, or one that
 * goes into force only later. Absent: null (the database pins the version in force).
 */
export async function clientPin(db: Query, code: string, value: unknown): Promise<number | null> {
  if (value === undefined || value === null || value === "") return null;
  const id = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(id) || id <= 0) throw refuse(400, "BAD_TEMPLATE_VERSION", "The form version this was started on is not a valid one.");
  const found = (
    await db.query<{ ok: boolean }>(
      `SELECT (v.published_at IS NOT NULL AND v.published_at <= NOW()) AS ok
       FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id
       WHERE v.id = $1 AND t.code = $2`,
      [id, code]
    )
  ).rows[0];
  if (!found?.ok) {
    throw refuse(400, "BAD_TEMPLATE_VERSION", `That is not a version of ${code} that has been in use. Reload the page and start the form again.`);
  }
  return id;
}

export type FormOutput = { id: number; version_id: number; sha256: string; format: "docx" | "pdf"; generated_at: string };

/** Records a form the library filled for a trainee: the version and the sha256 of the file it was filled from. */
export async function logOutput(ctx: Ctx, code: string, version: string, format: unknown): Promise<FormOutput> {
  if (ctx.actor.role !== "student") throw refuse(403, "FORBIDDEN", "Only a trainee's own printed forms are logged here.");
  if (format !== "docx" && format !== "pdf") throw refuse(400, "BAD_FORMAT", "Say whether it was a docx or a pdf.");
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
  return (
    await db.query<FormOutput>(
      `INSERT INTO form_outputs (student_id, version_id, sha256, format) VALUES ($1, $2, $3, $4)
       RETURNING id, version_id, sha256, format, generated_at`,
      [ctx.actor.id, row.id, row.sha256, format]
    )
  ).rows[0];
}
