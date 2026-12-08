import { createHash } from "node:crypto";
import type { Express } from "express";
import { unzipSync, zipSync, type Zippable } from "fflate";
import mammoth from "mammoth";
import type { Pool, PoolClient } from "pg";
import type { Scope } from "../auth/scope";
import { fillTemplate, UnsupportedTagError } from "../forms-core/fill";
import { sampleFillData } from "../forms-core/sample";
import type { FieldSchema, FieldType } from "../forms-core/sources";
import { cleanId, sameId } from "../services/ids";
import { logger } from "../services/logger";
import { phClock, phSql } from "../services/phTime";
import { deletePrivateFile, newStoredFileName, readPrivateFile, savePrivateFile } from "../services/privateFileStore";
import { facultyAudience, sees, visibleCampuses } from "./audience";
import { backupVersion } from "./backup";
import { describeDiff, diffVersions, headerFacts, type DiffReport } from "./diff";
import { parseFields, readDocx } from "./fields";
import { inspectDocx, scanFile } from "./guard";

/*
|--------------------------------------------------------------------------
| THE FORM TEMPLATE LIFECYCLE (Plan A, Task 4; design A §5, §6, §9)
|--------------------------------------------------------------------------
|
| Every change of a form template version goes through here, and each one
| writes its audit_log row inside the same transaction:
|
|   upload / edit   a new draft (never overwrites one): guard, virus scan,
|                   sanitise, store under a random key, encrypted backup (backup.ts),
|                   read the fields
|   submit          draft -> pending_approval, with the version it would
|                   replace, a proposed effective date and field mappings
|   approve         by the Director, typed "PUBLISH <code> v<version>" and a
|                   reason; publishes now, or at effective_at (publishDue)
|   schedule        the same, with a date (or a new date for an approved one)
|   reject          pending_approval -> draft, with a reason
|   rollback        an archived version published again, the current one
|                   archived; typed "ROLLBACK <code> v<version>"
|   publishDue      the job (templates.publish_due, every minute) that
|                   publishes approved versions whose date has come
|
| Who approves (D-03): the Director. Nobody approves a version they uploaded
| or edited, or one edited from a draft they uploaded (the edited_from chain
| back to the last version in force). An administrator only while no Director
| account is active, never for a seeded version, and never from an account
| one of the makers made or made after the version was uploaded; such an
| approval is flagged approval_fallback.
|
| Publishing is refused when
|   - the version has no file or fields yet (the seeder has not run, or
|     failed), or a field with an unknown source or an unsupported tag;
|   - another version was published after this one was sent for approval
|     (its change report would be against the wrong version: send it again);
|   - a field the version in force has and this one removes or renames is in
|     use (open rows pinned to the version in force, or an automation) and no
|     form_field_mappings row says where it goes. A rename is a guess of the
|     diff, so its old name counts as removed until a mapping confirms it.
|
| Two approvals of one template at once: the template row is locked FOR
| UPDATE, so they run one after the other; the second finds the first's
| work done and is refused (409). The unique index on the published version
| backs that up (23505 -> 409).
|
*/

export type Db = Pick<Pool, "query" | "connect">;
export type Tx = Pick<PoolClient, "query">;

/** Who is acting: the token's role (an instructor is a coordinator account acting as one) and id. */
export type Actor = { role: string; id: string; acting?: string };
export type Ctx = { db: Db; actor: Actor; scope?: Scope };

/** A refusal the person can act on: its status, a code and the details the screen shows. */
export class TemplateError extends Error {
  readonly expose = true as const;
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = "TemplateError";
  }
}

export const refuse = (status: number, code: string, message: string, details: Record<string, unknown> = {}) =>
  new TemplateError(status, code, message, details);

export type VersionRow = {
  id: number;
  template_id: number;
  code: string;
  title: string;
  campus_id: number | null;
  version: string;
  psu_revision: string | null;
  psu_revision_date: string | null;
  status: "draft" | "pending_approval" | "published" | "archived" | "purged";
  source_key: string | null;
  sha256: string | null;
  size_bytes: number | null;
  field_schema: FieldSchema | null;
  change_summary: string;
  supersedes_version_id: number | null;
  edited_from: number | null;
  uploaded_by_kind: string | null;
  uploaded_by_id: string | null;
  uploaded_at: string;
  submitted_at: string | null;
  approved_by_kind: string | null;
  approved_by_id: string | null;
  approved_at: string | null;
  approval_reason: string | null;
  approval_fallback: boolean;
  effective_at: string | null;
  published_at: string | null;
  archived_at: string | null;
  purge_after: string | null;
  purged_at: string | null;
  legal_hold: boolean;
  backup_key: string | null;
  backup_verified_at: string | null;
  schedule_failed_at: string | null;
  schedule_failure: string | null;
};

const VERSION_COLUMNS = `v.id, v.template_id, t.code, t.title, t.campus_id, v.version, v.psu_revision,
  to_char(v.psu_revision_date, 'YYYY-MM-DD') AS psu_revision_date, v.status, v.source_key, v.sha256, v.size_bytes,
  v.field_schema, v.change_summary, v.supersedes_version_id, v.edited_from, v.uploaded_by_kind, v.uploaded_by_id, v.uploaded_at,
  v.submitted_at, v.approved_by_kind, v.approved_by_id, v.approved_at, v.approval_reason, v.approval_fallback,
  v.effective_at, v.published_at, v.archived_at, to_char(v.purge_after, 'YYYY-MM-DD') AS purge_after, v.purged_at,
  t.legal_hold, v.backup_key, v.backup_verified_at, v.schedule_failed_at, v.schedule_failure`;

/**
 * A version as the API shows it: never its store or backup key. purge_after is the
 * scheduled deletion date of an archived version ("Scheduled for deletion on <date>";
 * not while legal_hold), has_backup and backup_verified_at its off-site copy (Task 5).
 */
export function versionView(row: VersionRow) {
  const { source_key: _key, backup_key: _backup, ...rest } = row;
  return {
    ...rest,
    has_file: Boolean(row.source_key && row.sha256 && row.status !== "purged"),
    has_backup: Boolean(row.backup_key),
    scheduled: row.status === "pending_approval" && row.approved_at !== null,
  };
}

// ---------------------------------------------------------------- reading

export async function findTemplate(db: Tx, code: string, lock = false) {
  const row = (
    await db.query<{ id: number; code: string; title: string; campus_id: number | null; retention_days: number | null; legal_hold: boolean }>(
      `SELECT id, code, title, campus_id, retention_days, legal_hold FROM form_templates WHERE code = $1${lock ? " FOR UPDATE" : ""}`,
      [code]
    )
  ).rows[0];
  if (!row) throw refuse(404, "NOT_FOUND", "That form template was not found.");
  return row;
}

export async function versionById(db: Tx, id: number, lock = false): Promise<VersionRow> {
  const row = (
    await db.query<VersionRow>(
      `SELECT ${VERSION_COLUMNS} FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id WHERE v.id = $1${lock ? " FOR UPDATE OF v" : ""}`,
      [id]
    )
  ).rows[0];
  if (!row) throw refuse(404, "NOT_FOUND", "That version was not found.");
  return row;
}

/** The version of a template by its number ("1.0"). */
export async function findVersion(db: Tx, code: string, version: string): Promise<VersionRow> {
  const row = (
    await db.query<VersionRow>(
      `SELECT ${VERSION_COLUMNS} FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id WHERE t.code = $1 AND v.version = $2`,
      [code, version]
    )
  ).rows[0];
  if (!row) throw refuse(404, "NOT_FOUND", "That version was not found.");
  return row;
}

async function publishedOf(db: Tx, templateId: number): Promise<VersionRow | null> {
  return (
    (
      await db.query<VersionRow>(
        `SELECT ${VERSION_COLUMNS} FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id
         WHERE v.template_id = $1 AND v.status = 'published'`,
        [templateId]
      )
    ).rows[0] ?? null
  );
}

const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The version's stored file, checked against its recorded sha256. */
export async function storedBytes(row: VersionRow): Promise<Uint8Array> {
  if (!row.source_key || !row.sha256 || row.status === "purged") {
    throw refuse(409, "NO_FILE", `${row.code} v${row.version} has no stored file${row.status === "purged" ? " (it was purged)" : " yet"}.`);
  }
  let buffer: Buffer;
  try {
    buffer = (await readPrivateFile(row.source_key)).buffer;
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 404) {
      throw refuse(409, "NO_FILE", `The file of ${row.code} v${row.version} is missing from the store.`);
    }
    throw error;
  }
  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  // Fail closed: a stored file that is not the one recorded is never served, filled or compared.
  if (sha256Of(bytes) !== row.sha256) throw new Error(`The stored file of ${row.code} v${row.version} does not match its recorded sha256.`);
  return bytes;
}

// ---------------------------------------------------------------- who may

const isDirector = (actor: Actor) => actor.role === "director";
const isAdmin = (actor: Actor) => actor.role === "admin";

export function requireAdmin(actor: Actor): void {
  if (!isAdmin(actor)) throw refuse(403, "FORBIDDEN", "Only the IT Administrator uploads and edits form templates.");
}

async function activeDirectorExists(db: Tx): Promise<boolean> {
  return (await db.query<{ ok: boolean }>(`SELECT EXISTS (SELECT 1 FROM directors WHERE is_active) AS ok`)).rows[0].ok;
}

/** One maker of a version: who uploaded or edited it, and when. */
type Maker = { kind: string | null; id: string | null; uploaded_at: Date };

/**
 * The makers of a version: its own uploader, and the uploader of every version it was
 * made from (edited_from) that was never in force, back to the last one that was
 * (published_at set), which a second person has already approved. The walk goes by
 * published_at, not status: a version can be archived without ever having been in
 * force (FM-10b, seeded archived), and its maker still counts (Task 4 re-review N1).
 */
async function makersOf(db: Tx, versionId: number): Promise<Maker[]> {
  return (
    await db.query<Maker>(
      `WITH RECURSIVE chain AS (
         SELECT id, edited_from, uploaded_by_kind, uploaded_by_id, uploaded_at, 0 AS depth
           FROM form_template_versions WHERE id = $1
         UNION ALL
         SELECT p.id, p.edited_from, p.uploaded_by_kind, p.uploaded_by_id, p.uploaded_at, c.depth + 1
           FROM form_template_versions p JOIN chain c ON p.id = c.edited_from
          WHERE p.published_at IS NULL AND c.depth < 500
       )
       SELECT uploaded_by_kind AS kind, uploaded_by_id AS id, uploaded_at FROM chain`,
      [versionId]
    )
  ).rows;
}

/**
 * The administrator approving under the fallback must be a real second person:
 * not an account one of the makers made (its admin grant's granted_by, or the
 * account.create audit row), and not one made after the work began (D-03, review I4).
 */
async function fallbackAccountCheck(db: Tx, actor: Actor, makers: Maker[]): Promise<void> {
  const account = (
    await db.query<{ made_at: Date | null; granted_by: string[]; created_by: string[] }>(
      `SELECT COALESCE(
                (SELECT MIN(g.granted_at) FROM role_grants g
                  WHERE g.account_kind = 'admin' AND g.role = 'admin' AND TRIM(g.account_id) = TRIM(a.admin_id)),
                a.created_at::timestamptz) AS made_at,
              ARRAY(SELECT COALESCE(g.granted_by, '') FROM role_grants g
                     WHERE g.account_kind = 'admin' AND TRIM(g.account_id) = TRIM(a.admin_id)) AS granted_by,
              ARRAY(SELECT l.actor_id FROM audit_log l
                     WHERE l.action = 'account.create' AND l.entity_type = 'admin' AND TRIM(l.entity_id) = TRIM(a.admin_id)) AS created_by
         FROM system_admins a WHERE TRIM(a.admin_id) = $1`,
      [cleanId(actor.id)]
    )
  ).rows[0];
  if (!account || !account.made_at) throw refuse(403, "FORBIDDEN", "Your administrator account was not found.");
  const makerIds = makers.filter((m) => m.kind === "admin").map((m) => m.id);
  if ([...account.granted_by, ...account.created_by].some((by) => makerIds.some((id) => sameId(by, id)))) {
    throw refuse(403, "FALLBACK_SAME_PERSON", "Your account was made by someone who uploaded or edited this version, so only the OJT Director can approve it.");
  }
  const started = Math.min(...makers.map((m) => new Date(m.uploaded_at).getTime()));
  if (new Date(account.made_at).getTime() > started) {
    throw refuse(403, "FALLBACK_ACCOUNT_TOO_NEW", "Your account was made after this version was uploaded, so only the OJT Director can approve it.");
  }
}

/**
 * D-03: the Director approves; nobody approves a version they uploaded or edited (or a
 * draft it was made from); an administrator only while no Director account is active,
 * only for a version people made (a seeded one waits for the Director), and only from
 * an account none of its makers made, older than the work (approval_fallback).
 * Returns the fallback flag.
 */
async function approverCheck(db: Tx, actor: Actor, versionId: number): Promise<boolean> {
  const makers = await makersOf(db, versionId);
  if (makers.some((m) => m.kind === actor.role && sameId(m.id, actor.id))) {
    throw refuse(403, "OWN_UPLOAD", "You uploaded or edited this version (or a draft it was made from), so someone else must approve it.");
  }
  if (isDirector(actor)) return false;
  if (isAdmin(actor)) {
    if (await activeDirectorExists(db)) throw refuse(403, "DIRECTOR_APPROVES", "The OJT Director approves form templates.");
    if (makers.some((m) => m.kind !== "admin")) {
      throw refuse(403, "DIRECTOR_APPROVES_SEED", "This version came with the app, not from a person, so only the OJT Director can approve it.");
    }
    await fallbackAccountCheck(db, actor, makers);
    return true;
  }
  throw refuse(403, "FORBIDDEN", "Only the OJT Director approves form templates.");
}

const REASON_MIN = 10;
export function checkReason(reason: unknown): string {
  const text = typeof reason === "string" ? reason.trim() : "";
  if (text.length < REASON_MIN) throw refuse(400, "REASON_REQUIRED", `Give a reason of at least ${REASON_MIN} characters.`);
  if (text.length > 2000) throw refuse(400, "REASON_TOO_LONG", "The reason is too long (2000 characters at most).");
  return text;
}

/** The exact words the approver types: "PUBLISH FM-AA-INT-13 v2.1". */
export const confirmationText = (word: "PUBLISH" | "ROLLBACK", code: string, version: string) => `${word} ${code} v${version}`;

function checkConfirmation(typed: unknown, expected: string): void {
  if (typed !== expected) throw refuse(400, "CONFIRMATION_MISMATCH", `Type exactly: ${expected}`, { expected });
}

// ---------------------------------------------------------------- audit

export async function audit(db: Tx, actor: Actor, action: string, versionId: number, details: Record<string, unknown>): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
     VALUES ($1, $2, $3, 'form_template_version', $4, $5)`,
    [actor.role, actor.id, action, String(versionId), JSON.stringify(details)]
  );
}

/** One transaction; a second published version (23505) is a 409. */
export async function inTransaction<T>(db: Db, run: (client: Tx) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if ((error as { code?: string }).code === "23505") {
      throw refuse(409, "CONFLICT", "Someone else changed this form template at the same moment. Reload and try again.");
    }
    throw error;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------- the file pipeline (design A §5)

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const utf8 = new TextDecoder("utf-8", { fatal: true });
const ATTACHED_TEMPLATE_REL = /<Relationship\b[^>]*\bType\s*=\s*(["'])[^"']*\/attachedTemplate\1[^>]*\/>/g;
const ATTACHED_TEMPLATE_ELEMENT = /<(?:[A-Za-z_][\w.-]*:)?attachedTemplate\b[^>]*\/>/g;

/**
 * The stored copy leaves out the attachedTemplate link (a Word template on the
 * author's own drive, file:///C:\...), which the guard lets through because 9
 * official forms carry one: the relationship and the settings element naming it.
 * Anything else is kept byte for byte; a file without one is returned unchanged.
 */
export function stripAttachedTemplate(bytes: Uint8Array): Uint8Array {
  const entries = unzipSync(bytes);
  const relsName = "word/_rels/settings.xml.rels";
  const rels = entries[relsName];
  if (!rels) return bytes;
  const relsText = utf8.decode(rels);
  if (!ATTACHED_TEMPLATE_REL.test(relsText)) return bytes;
  ATTACHED_TEMPLATE_REL.lastIndex = 0;
  const out: Zippable = {};
  for (const [name, data] of Object.entries(entries)) {
    if (name === relsName) out[name] = new TextEncoder().encode(relsText.replace(ATTACHED_TEMPLATE_REL, ""));
    else if (name === "word/settings.xml") out[name] = new TextEncoder().encode(utf8.decode(data).replace(ATTACHED_TEMPLATE_ELEMENT, ""));
    else out[name] = data;
  }
  return zipSync(out, { level: 6 });
}

type Prepared = { bytes: Uint8Array; sha256: string; schema: FieldSchema; revision: string | null; revisionDate: string | null; scan: string };

/** Steps 1-6 of the pipeline: guard, virus scan, sanitise, fields. Throws a 422 naming the reason. */
export async function prepareFile(bytes: Uint8Array): Promise<Prepared> {
  const verdict = inspectDocx(bytes);
  if (!verdict.ok) throw refuse(422, "REJECTED", `The file was refused: ${verdict.detail}.`, { reason: verdict.reason });
  const scan = await scanFile(bytes);
  if (scan === "infected") {
    throw refuse(422, "REJECTED", "The virus scan did not pass the file (or could not run, so it is refused).", { reason: "virus" });
  }
  const stored = stripAttachedTemplate(bytes);
  if (stored !== bytes) {
    const again = inspectDocx(stored);
    if (!again.ok) throw refuse(422, "REJECTED", `The file was refused: ${again.detail}.`, { reason: again.reason });
  }
  const schema = parseFields(stored);
  const header = headerFacts(readDocx(stored).headerText);
  return {
    bytes: stored,
    sha256: sha256Of(stored),
    schema,
    revision: header.revision === null ? null : `Rev. ${header.revision}`,
    revisionDate: header.date,
    scan,
  };
}

/** What stops a version from being approved or published: no file, no fields, or a field the filler cannot fill. */
export function readinessProblems(row: Pick<VersionRow, "source_key" | "sha256" | "field_schema">): string[] {
  const problems: string[] = [];
  if (!row.source_key || !row.sha256) problems.push("The version has no stored file yet.");
  if (!Array.isArray(row.field_schema)) problems.push("The version's fields have not been read yet.");
  for (const field of row.field_schema ?? []) {
    if (field.unknownSource === true) problems.push(`{{${field.name}}} names a source the app does not know.`);
    if (field.unsupportedTag === true) problems.push(`{{${field.name}}} is a tag the app cannot fill.`);
  }
  return problems;
}

function requireReady(row: VersionRow): void {
  const problems = readinessProblems(row);
  if (problems.length) throw refuse(422, "NOT_READY", `${row.code} v${row.version} cannot be published: ${problems.join(" ")}`, { problems });
}

const VERSION_NUMBER = /^\d{1,3}\.\d{1,3}$/;

/** The next minor version after the template's highest ("1.0" -> "1.1"). */
async function nextVersion(db: Tx, templateId: number): Promise<string> {
  const rows = (await db.query<{ version: string }>(`SELECT version FROM form_template_versions WHERE template_id = $1`, [templateId])).rows;
  let best: [number, number] = [1, -1];
  for (const { version } of rows) {
    const [major, minor] = version.split(".").map(Number);
    if (!Number.isInteger(major) || !Number.isInteger(minor)) continue;
    if (major > best[0] || (major === best[0] && minor > best[1])) best = [major, minor];
  }
  return `${best[0]}.${best[1] + 1}`;
}

function checkSummary(summary: unknown): string {
  const text = typeof summary === "string" ? summary.trim() : "";
  if (!text) throw refuse(400, "SUMMARY_REQUIRED", "Say what changed in this version.");
  if (text.length > 2000) throw refuse(400, "SUMMARY_TOO_LONG", "The change summary is too long (2000 characters at most).");
  return text;
}

/** Stores a prepared file and inserts the draft with its audit row. Removes the stored file if the insert fails. */
export async function createDraft(
  ctx: Ctx,
  code: string,
  prepared: Prepared,
  options: { version?: unknown; changeSummary: unknown; schema?: FieldSchema; editedFrom?: number; action: string; details: Record<string, unknown> }
): Promise<VersionRow> {
  // Also used by retention.ts (restore from backup as a draft).
  requireAdmin(ctx.actor);
  const changeSummary = checkSummary(options.changeSummary);
  if (options.version !== undefined && options.version !== null && options.version !== "" && !(typeof options.version === "string" && VERSION_NUMBER.test(options.version))) {
    throw refuse(400, "BAD_VERSION", "A version number is like 1.1 or 2.0.");
  }
  await findTemplate(ctx.db as unknown as Tx, code);
  const key = newStoredFileName("template.docx");
  await savePrivateFile({ buffer: Buffer.from(prepared.bytes), mimetype: DOCX, originalname: key } as Express.Multer.File, key);
  let row: VersionRow;
  try {
    row = await inTransaction(ctx.db, async (client) => {
      const template = await findTemplate(client, code, true);
      const version = typeof options.version === "string" && options.version ? options.version : await nextVersion(client, template.id);
      const exists = await client.query(`SELECT 1 FROM form_template_versions WHERE template_id = $1 AND version = $2`, [template.id, version]);
      if (exists.rowCount) throw refuse(409, "VERSION_EXISTS", `${code} already has a version ${version}.`);
      const published = await publishedOf(client, template.id);
      const id = (
        await client.query<{ id: number }>(
          `INSERT INTO form_template_versions
             (template_id, version, psu_revision, psu_revision_date, status, source_key, sha256, size_bytes, field_schema,
              change_summary, supersedes_version_id, uploaded_by_kind, uploaded_by_id, edited_from)
           VALUES ($1, $2, $3, $4, 'draft', $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13) RETURNING id`,
          [
            template.id,
            version,
            prepared.revision,
            prepared.revisionDate,
            key,
            prepared.sha256,
            prepared.bytes.length,
            JSON.stringify(options.schema ?? prepared.schema),
            changeSummary,
            published?.id ?? null,
            ctx.actor.role,
            ctx.actor.id,
            options.editedFrom ?? null,
          ]
        )
      ).rows[0].id;
      await audit(client, ctx.actor, options.action, id, {
        code,
        version,
        sha256: prepared.sha256,
        size_bytes: prepared.bytes.length,
        fields: (options.schema ?? prepared.schema).length,
        virus_scan: prepared.scan,
        ...options.details,
      });
      return versionById(client, id);
    });
  } catch (error) {
    await deletePrivateFile(key).catch((err) => logger.warn({ err, key }, "a template file left after a failed upload could not be removed"));
    throw error;
  }
  // Design A §7: the off-site copy is made at upload time. A failure never fails the
  // upload: the backup stays missing, and the purge job keeps the file (backup.ts).
  const backup = await backupVersion(
    ctx.db,
    { versionId: row.id, code, version: row.version, sha256: prepared.sha256, sourceKey: key, actor: ctx.actor },
    prepared.bytes
  ).catch((err) => {
    logger.error({ err, versionId: row.id }, "template backup failed");
    return null;
  });
  return backup?.key ? versionById(ctx.db as unknown as Tx, row.id) : row;
}

/** Upload: a new draft from a .docx (the route has checked the file name ends in .docx). */
export async function uploadVersion(ctx: Ctx, code: string, bytes: Uint8Array, options: { version?: unknown; changeSummary: unknown }): Promise<VersionRow> {
  requireAdmin(ctx.actor);
  checkSummary(options.changeSummary);
  const prepared = await prepareFile(bytes);
  return createDraft(ctx, code, prepared, { ...options, action: "template.upload", details: {} });
}

// ---------------------------------------------------------------- in-system edit

export type TextPatch = { find: string; replace: string };
export type SchemaPatch = Record<string, { label?: string; required?: boolean; type?: FieldType }>;

const XML_TEXT_RUN = /(<w:t\b[^>]*>)([^<]*)(<\/w:t>)/g;
const XML_PARAGRAPH = /<w:p\b[^>]*?(?:\/>|>[\s\S]*?<\/w:p>)/g;
const NAMED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const decodeXml = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (_m, ref: string) => {
    if (ref[0] !== "#") return NAMED[ref.toLowerCase()];
    const point = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    if (!Number.isInteger(point) || point < 0 || point > 0x10ffff) {
      throw refuse(400, "BAD_XML", `The form's text has a character reference that is not a character (&${ref.slice(0, 12)};).`);
    }
    return String.fromCodePoint(point);
  });
const encodeXml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Replaces `find` with `replace` in one paragraph's text, across its runs. Returns the paragraph and how many were replaced. */
function patchParagraph(xml: string, find: string, replace: string): [string, number] {
  const runs = [...xml.matchAll(XML_TEXT_RUN)];
  if (!runs.length) return [xml, 0];
  const texts = runs.map((m) => decodeXml(m[2]));
  const starts: number[] = [];
  let length = 0;
  for (const text of texts) {
    starts.push(length);
    length += text.length;
  }
  const joined = texts.join("");
  const hits: number[] = [];
  for (let at = joined.indexOf(find); at >= 0; at = joined.indexOf(find, at + find.length)) hits.push(at);
  if (!hits.length) return [xml, 0];
  const runAt = (offset: number) => {
    let i = starts.length - 1;
    while (i > 0 && starts[i] > offset) i--;
    return i;
  };
  // Last first, so an earlier hit's offsets are still those of the original text.
  for (const at of hits.reverse()) {
    const end = at + find.length;
    const a = runAt(at);
    const b = runAt(end - 1);
    const head = texts[a].slice(0, at - starts[a]);
    if (a === b) {
      texts[a] = head + replace + texts[a].slice(end - starts[a]);
    } else {
      texts[a] = head + replace;
      for (let k = a + 1; k < b; k++) texts[k] = "";
      texts[b] = texts[b].slice(end - starts[b]);
    }
  }
  let i = 0;
  const patched = xml.replace(XML_TEXT_RUN, (_m, open: string, _text: string, close: string) => {
    const text = texts[i++];
    const preserve = /\sxml:space\s*=/.test(open) ? open : open.replace(/^<w:t\b/, '<w:t xml:space="preserve"');
    return `${preserve}${encodeXml(text)}${close}`;
  });
  return [patched, hits.length];
}

/** The text patches applied to the body, headers and footers. Each find must be found at least once. */
export function applyTextPatches(bytes: Uint8Array, patches: TextPatch[]): Uint8Array {
  if (!patches.length) return bytes;
  const entries = unzipSync(bytes);
  const parts = Object.keys(entries).filter((name) => name === "word/document.xml" || /^word\/(header|footer)\d*\.xml$/.test(name));
  const texts = new Map(parts.map((name) => [name, utf8.decode(entries[name])]));
  for (const { find, replace } of patches) {
    let count = 0;
    for (const [name, xml] of texts) {
      const next = xml.replace(XML_PARAGRAPH, (paragraph) => {
        const [patched, n] = patchParagraph(paragraph, find, replace);
        count += n;
        return patched;
      });
      texts.set(name, next);
    }
    if (count === 0) throw refuse(400, "TEXT_NOT_FOUND", `The text "${find.slice(0, 80)}" is not in the form.`, { find });
  }
  const out: Zippable = {};
  for (const [name, data] of Object.entries(entries)) out[name] = texts.has(name) ? new TextEncoder().encode(texts.get(name)!) : data;
  return zipSync(out, { level: 6 });
}

const EDITABLE_TYPES: readonly FieldType[] = ["text", "date", "number", "checkbox"];

function checkTextPatches(value: unknown): TextPatch[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 50) throw refuse(400, "BAD_PATCH", "Text changes are a list of at most 50 {find, replace}.");
  return value.map((item) => {
    const find = (item as { find?: unknown })?.find;
    const replace = (item as { replace?: unknown })?.replace;
    if (typeof find !== "string" || !find || find.length > 500 || typeof replace !== "string" || replace.length > 2000) {
      throw refuse(400, "BAD_PATCH", "Each text change needs the text to find (1-500 characters) and its replacement (at most 2000).");
    }
    return { find, replace };
  });
}

function applySchemaPatch(schema: FieldSchema, value: unknown): FieldSchema {
  if (value === undefined || value === null) return schema;
  if (typeof value !== "object" || Array.isArray(value)) throw refuse(400, "BAD_PATCH", "Field changes are keyed by field name.");
  const patch = value as Record<string, unknown>;
  const names = new Set(schema.map((f) => f.name));
  for (const name of Object.keys(patch)) {
    if (!names.has(name)) throw refuse(400, "UNKNOWN_FIELD", `The form has no field {{${name}}}.`, { field: name });
  }
  return schema.map((field) => {
    const change = patch[field.name] as { label?: unknown; required?: unknown; type?: unknown } | undefined;
    if (!change) return field;
    const next = { ...field };
    if (change.label !== undefined) {
      if (typeof change.label !== "string" || !change.label.trim() || change.label.length > 120) throw refuse(400, "BAD_PATCH", "A label is 1-120 characters.");
      next.label = change.label.trim();
    }
    if (change.required !== undefined) {
      if (typeof change.required !== "boolean") throw refuse(400, "BAD_PATCH", "required is true or false.");
      next.required = change.required;
    }
    if (change.type !== undefined) {
      if (field.type === "loop" || !EDITABLE_TYPES.includes(change.type as FieldType)) {
        throw refuse(400, "BAD_PATCH", `A field's type is one of ${EDITABLE_TYPES.join(", ")}, and a list stays a list.`);
      }
      next.type = change.type as FieldType;
    }
    return next;
  });
}

/** Edit in the system: a new draft from an existing version's file with text changes and field settings. Never overwrites. */
export async function editVersion(
  ctx: Ctx,
  code: string,
  fromVersion: string,
  edits: { schemaPatch?: unknown; textPatches?: unknown },
  changeSummary: unknown
): Promise<VersionRow> {
  requireAdmin(ctx.actor);
  checkSummary(changeSummary);
  const patches = checkTextPatches(edits.textPatches);
  if (!patches.length && (edits.schemaPatch === undefined || edits.schemaPatch === null)) {
    throw refuse(400, "NOTHING_TO_CHANGE", "Give at least one text change or field change.");
  }
  const from = await findVersion(ctx.db as unknown as Tx, code, fromVersion);
  const source = await storedBytes(from);
  const prepared = await prepareFile(applyTextPatches(source, patches));
  const schema = applySchemaPatch(prepared.schema, edits.schemaPatch);
  return createDraft(ctx, code, prepared, {
    changeSummary,
    schema,
    editedFrom: from.id,
    action: "template.edit",
    details: { from_version: from.version, text_changes: patches.length },
  });
}

// ---------------------------------------------------------------- diff, preview

export type ChangeReport = { against: { id: number; version: string } | null; report: DiffReport | null; lines: string[] };

async function changeReport(base: VersionRow | null, row: VersionRow): Promise<ChangeReport> {
  if (!base) return { against: null, report: null, lines: ["The first version of this form: nothing to compare with."] };
  if (!Array.isArray(base.field_schema) || !Array.isArray(row.field_schema)) {
    throw refuse(409, "NOT_READY", "The fields of one of the two versions have not been read yet.");
  }
  const report = diffVersions({ bytes: await storedBytes(base), schema: base.field_schema }, { bytes: await storedBytes(row), schema: row.field_schema });
  return { against: { id: base.id, version: base.version }, report, lines: describeDiff(report) };
}

export function requireReviewer(actor: Actor): void {
  if (!isAdmin(actor) && !isDirector(actor)) throw refuse(403, "FORBIDDEN", "Only the IT Administrator and the OJT Director see this.");
}

/** The change report of a version against the version in force (or another of the template's versions). */
export async function diffVersion(ctx: Ctx, id: number, againstVersion?: string): Promise<ChangeReport & { publishBlock: PublishBlock }> {
  requireReviewer(ctx.actor);
  const db = ctx.db as unknown as Tx;
  const row = await versionById(db, id);
  let base: VersionRow | null;
  if (againstVersion) base = await findVersion(db, row.code, againstVersion);
  else {
    const published = await publishedOf(db, row.template_id);
    base = published && published.id !== row.id ? published : null;
  }
  const result = await changeReport(base, row);
  const published = await publishedOf(db, row.template_id);
  // An archived version can only go back in force by a rollback, which counts the mappings of the
  // rollback itself, never those stored at its own submission long ago (I3): the report says the same,
  // so the rollback dialog asks for a mapping of every field the rollback would refuse over (T9 M2).
  const block =
    published && published.id !== row.id ? await publishBlock(db, published, row, row.status === "archived" ? new Set<string>() : undefined) : NO_BLOCK;
  return { ...result, publishBlock: block };
}

/** Keeps a preview's HTML inert: no links out, pictures only as data. */
function inertHtml(html: string): string {
  return html
    .replace(/\s(href)\s*=\s*("([^"]*)"|'([^']*)')/gi, (match, _attr, _q, a, b) => (String(a ?? b ?? "").startsWith("#") ? match : ""))
    .replace(/\s(src)\s*=\s*("([^"]*)"|'([^']*)')/gi, (match, _attr, _q, a, b) => (/^data:image\/(png|jpe?g|gif|bmp|webp);/i.test(String(a ?? b ?? "")) ? match : ""));
}

/** Filled with the sample trainee (forms-core/sample.ts, never a real record), as HTML and as the .docx. */
export async function previewVersion(ctx: Ctx, id: number): Promise<{ html: string; docx: Uint8Array; unknownSources: string[] }> {
  requireReviewer(ctx.actor);
  const row = await versionById(ctx.db as unknown as Tx, id);
  if (!Array.isArray(row.field_schema)) throw refuse(409, "NOT_READY", "The fields of this version have not been read yet.");
  const bytes = await storedBytes(row);
  let docx: Uint8Array;
  try {
    docx = fillTemplate(bytes, sampleFillData(row.field_schema));
  } catch (error) {
    if (error instanceof UnsupportedTagError) throw refuse(422, "UNSUPPORTED_TAG", error.message, { tags: error.tags });
    throw error;
  }
  // mammoth: no external files (externalFileAccess false); the guard already refused external links.
  const converted = await mammoth.convertToHtml({ buffer: Buffer.from(docx) }, { externalFileAccess: false });
  return {
    html: inertHtml(converted.value),
    docx,
    unknownSources: row.field_schema.filter((f) => f.unknownSource === true).map((f) => f.name),
  };
}

// ---------------------------------------------------------------- the publish block

export type PublishBlock = { blocked: boolean; fields: string[]; openRows: Record<string, number>; automations: string[] };
const NO_BLOCK: PublishBlock = Object.freeze({ blocked: false, fields: [], openRows: {}, automations: [] }) as PublishBlock;

/**
 * Rows still being filled ("open", not yet submitted) of the submission tables,
 * pinned to a version (template_version_id; Task 7 sets it when a submission starts):
 *   journals                Returned (sent back; the trainee edits and resubmits)
 *   daily_reports           no submitted week's journal covers its day yet
 *   documents               Rejected (to be done again)
 *   student_feedback_forms  not submitted
 *   site_visits             planned (the visit report is not written)
 * final_evaluations, overtime_requests and hard_copies are submitted when made.
 */
export async function openRowsPinnedTo(db: Tx, versionId: number): Promise<Record<string, number>> {
  const rows = (
    await db.query<{ source: string; open: number }>(
      `SELECT 'journals' AS source, COUNT(*)::int AS open FROM journals WHERE template_version_id = $1 AND status = 'Returned'
       UNION ALL
       SELECT 'daily_reports', COUNT(*)::int FROM daily_reports d
        WHERE d.template_version_id = $1
          AND NOT EXISTS (SELECT 1 FROM journals j WHERE j.student_id = d.student_id AND d.report_date >= j.week_start
                            AND d.report_date < j.week_start + 7 AND j.status <> 'Returned')
       UNION ALL
       SELECT 'documents', COUNT(*)::int FROM documents WHERE template_version_id = $1 AND status = 'Rejected'
       UNION ALL
       SELECT 'student_feedback_forms', COUNT(*)::int FROM student_feedback_forms WHERE template_version_id = $1 AND submitted_at IS NULL
       UNION ALL
       SELECT 'site_visits', COUNT(*)::int FROM site_visits WHERE template_version_id = $1 AND status = 'planned'`,
      [versionId]
    )
  ).rows;
  return Object.fromEntries(rows.filter((r) => r.open > 0).map((r) => [r.source, r.open]));
}

/**
 * The fields of a template that automations read (scheduled reports, reminders that
 * quote a form). None today: Task 7 fills the trainee's forms on the phone, from the
 * version a submission is pinned to, so no server job reads a template's fields.
 * TODO(Plan A Task 8 and later): the first server-side fills (Task 8's PDF job, then
 * the office's forms FM-AA-INT-05/08/09/16) answer here with the fields they read, so
 * the publish block also covers them.
 */
export function automationFieldsOf(_code: string): string[] {
  return [];
}

/** Whether publishing `next` over `current` would drop a field still in use with no mapping. */
/** `mapped`: the old field names mapped for this publish; by default those stored for `next` at its submit. */
export async function publishBlock(db: Tx, current: VersionRow, next: VersionRow, mapped?: ReadonlySet<string>): Promise<PublishBlock> {
  const { report } = await changeReport(current, next);
  if (!report) return NO_BLOCK;
  const atRisk = [...new Set([...report.fieldsRemoved, ...report.fieldsRenamed.map((r) => r.from)])];
  if (!atRisk.length) return NO_BLOCK;
  const covered =
    mapped ??
    new Set((await db.query<{ from_field: string }>(`SELECT from_field FROM form_field_mappings WHERE version_id = $1`, [next.id])).rows.map((r) => r.from_field));
  const unmapped = atRisk.filter((field) => !covered.has(field));
  if (!unmapped.length) return NO_BLOCK;
  const openRows = await openRowsPinnedTo(db, current.id);
  const automations = automationFieldsOf(current.code);
  const inOpenRows = Object.keys(openRows).length > 0;
  const fields = unmapped.filter((field) => inOpenRows || automations.includes(field));
  return { blocked: fields.length > 0, fields, openRows, automations: automations.filter((f) => unmapped.includes(f)) };
}

function requireNoBlock(block: PublishBlock, row: VersionRow): void {
  if (!block.blocked) return;
  throw refuse(
    422,
    "FIELDS_IN_USE",
    `${row.code} v${row.version} removes or renames fields still in use (${block.fields.map((f) => `{{${f}}}`).join(", ")}). Map each to a field of the new version, or to nothing (in the submission, or in the rollback request).`,
    { fields: block.fields, openRows: block.openRows, automations: block.automations }
  );
}

// ---------------------------------------------------------------- submit

export type Mapping = { from: string; to: string | null };

function checkMappings(value: unknown): Mapping[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 200) throw refuse(400, "BAD_MAPPING", "Field mappings are a list of {from, to}.");
  return value.map((item) => {
    const from = (item as { from?: unknown })?.from;
    const to = (item as { to?: unknown })?.to;
    if (typeof from !== "string" || !from || (to !== null && to !== undefined && typeof to !== "string")) {
      throw refuse(400, "BAD_MAPPING", "Each mapping names the old field and the new field (or null for none).");
    }
    return { from, to: typeof to === "string" && to ? to : null };
  });
}

/** Each mapping names a field `next` removes or renames from `current`, and a field `next` has (or none). */
async function validateMappings(mappings: Mapping[], current: VersionRow | null, next: VersionRow): Promise<void> {
  if (!mappings.length) return;
  if (!current) throw refuse(400, "BAD_MAPPING", "There is no version in force, so there is nothing to map from.");
  const { report } = await changeReport(current, next);
  const dropped = new Set([...(report?.fieldsRemoved ?? []), ...(report?.fieldsRenamed ?? []).map((r) => r.from)]);
  const names = new Set((next.field_schema ?? []).map((f) => f.name));
  for (const mapping of mappings) {
    if (!dropped.has(mapping.from)) throw refuse(400, "BAD_MAPPING", `{{${mapping.from}}} is not removed or renamed by this version.`, { field: mapping.from });
    if (mapping.to !== null && !names.has(mapping.to)) throw refuse(400, "BAD_MAPPING", `This version has no field {{${mapping.to}}}.`, { field: mapping.to });
  }
}

function parseWhen(value: unknown, what: string): Date | null {
  if (value === undefined || value === null || value === "") return null;
  const when = typeof value === "string" ? new Date(value) : null;
  if (!when || Number.isNaN(when.getTime()) || !/^\d{4}-\d{2}-\d{2}/.test(value as string)) {
    throw refuse(400, "BAD_DATE", `${what} must be a date and time (ISO 8601).`);
  }
  return when;
}

/** draft -> pending_approval: the version in force it would replace, a proposed effective date, mappings for dropped fields. */
export async function submitVersion(ctx: Ctx, id: number, options: { effectiveAt?: unknown; mappings?: unknown } = {}): Promise<VersionRow> {
  requireAdmin(ctx.actor);
  const effectiveAt = parseWhen(options.effectiveAt, "The effective date");
  const mappings = checkMappings(options.mappings);
  return inTransaction(ctx.db, async (client) => {
    const first = await versionById(client, id);
    await findTemplate(client, first.code, true);
    const row = await versionById(client, id, true);
    if (row.status !== "draft") throw refuse(409, "WRONG_STATUS", `${row.code} v${row.version} is ${row.status.replace("_", " ")}, not a draft.`);
    requireReady(row);
    const published = await publishedOf(client, row.template_id);
    await validateMappings(mappings, published, row);
    await client.query(`DELETE FROM form_field_mappings WHERE version_id = $1`, [id]);
    for (const mapping of mappings) {
      await client.query(`INSERT INTO form_field_mappings (version_id, from_field, to_field) VALUES ($1, $2, $3)`, [id, mapping.from, mapping.to]);
    }
    await client.query(
      `UPDATE form_template_versions
       SET status = 'pending_approval', submitted_at = NOW(), supersedes_version_id = $2, effective_at = $3
       WHERE id = $1`,
      [id, published?.id ?? null, effectiveAt]
    );
    await audit(client, ctx.actor, "template.submit", id, {
      code: row.code,
      version: row.version,
      replaces: published?.version ?? null,
      effective_at: effectiveAt?.toISOString() ?? null,
      mappings: mappings.map((m) => `${m.from} -> ${m.to ?? "(none)"}`),
    });
    return versionById(client, id);
  });
}

// ---------------------------------------------------------------- approve, schedule, publish

export async function retentionDays(db: Tx, templateRetention: number | null): Promise<number> {
  if (templateRetention) return templateRetention;
  const value = (await db.query<{ value: string }>(`SELECT value FROM ojt_settings WHERE key = 'template_retention_days'`)).rows[0]?.value;
  const days = Number(value);
  return Number.isInteger(days) && days >= 7 && days <= 365 ? days : 30;
}

/** Archives the version in force (if any) and publishes `row`, with their audit rows. Locks are held by the caller. */
async function publishLocked(client: Tx, actor: Actor, template: { id: number; retention_days: number | null }, row: VersionRow, details: Record<string, unknown>): Promise<void> {
  const current = await publishedOf(client, template.id);
  if (current && current.id !== row.id) {
    const days = await retentionDays(client, template.retention_days);
    await client.query(
      `UPDATE form_template_versions SET status = 'archived', archived_at = NOW(), purge_after = ${phSql.today} + $2::int WHERE id = $1`,
      [current.id, days]
    );
    await audit(client, actor, "template.archive", current.id, { code: row.code, version: current.version, replaced_by: row.version, retention_days: days });
  }
  await client.query(
    `UPDATE form_template_versions SET status = 'published', published_at = NOW(), archived_at = NULL, purge_after = NULL WHERE id = $1`,
    [row.id]
  );
  const told = await planNotices(client, row, current && current.id !== row.id ? current.id : null);
  await audit(client, actor, "template.publish", row.id, { code: row.code, version: row.version, replaces: current?.version ?? null, faculty_to_tell: told, ...details });
}

/**
 * Design A §8: who is told that `row` is in force, written down in the publish's own
 * transaction (so every publish path tells, and only a publish that commits does): one
 * 'published' row per faculty member in scope (audience.ts). The job templates.notify
 * sends them. Returns how many.
 */
async function planNotices(client: Tx, row: VersionRow, replacedId: number | null): Promise<number> {
  const audience = await facultyAudience(client, row.campus_id);
  if (!audience.length) return 0;
  const planned = await client.query(
    `INSERT INTO template_notices (version_id, published_at, replaced_version_id, account_kind, account_id, stage)
     SELECT v.id, v.published_at, $2, 'faculty', who, 'published'
       FROM form_template_versions v, unnest($3::text[]) AS who
      WHERE v.id = $1
     ON CONFLICT DO NOTHING`,
    [row.id, replacedId, audience.map((member) => member.id)]
  );
  return planned.rowCount ?? 0;
}

type Decision = { confirmText?: unknown; reason?: unknown; effectiveAt?: unknown };

/**
 * approve (mode "approve") or schedule (mode "schedule": a date is required, and an
 * approved version waiting for its date may be given a new one). Publishes now when
 * the effective date is missing or has passed.
 */
async function decide(ctx: Ctx, id: number, decision: Decision, mode: "approve" | "schedule"): Promise<VersionRow> {
  const effectiveAt = parseWhen(decision.effectiveAt, "The effective date");
  if (mode === "schedule" && !effectiveAt) throw refuse(400, "BAD_DATE", "Give the date and time the version takes effect.");
  return inTransaction(ctx.db, async (client) => {
    const first = await versionById(client, id);
    const template = await findTemplate(client, first.code, true);
    const row = await versionById(client, id, true);
    const fallback = await approverCheck(client, ctx.actor, row.id);
    if (row.status !== "pending_approval") {
      throw refuse(409, "WRONG_STATUS", `${row.code} v${row.version} is ${row.status.replace("_", " ")}, not awaiting approval.`, { status: row.status });
    }
    const approved = row.approved_at !== null;
    if (approved && mode === "approve") {
      throw refuse(409, "ALREADY_APPROVED", `${row.code} v${row.version} is already approved and takes effect on ${new Date(row.effective_at!).toISOString()}.`);
    }
    checkConfirmation(decision.confirmText, confirmationText("PUBLISH", row.code, row.version));
    const reason = checkReason(decision.reason);
    requireReady(row);
    const current = await publishedOf(client, template.id);
    if ((current?.id ?? null) !== row.supersedes_version_id) {
      throw refuse(
        409,
        "STALE",
        `Another version of ${row.code} was published after v${row.version} was sent for approval, so its change report is out of date. Send it back to draft and submit it again.`
      );
    }
    if (current) requireNoBlock(await publishBlock(client, current, row), row);
    const when = effectiveAt ?? (row.effective_at ? new Date(row.effective_at) : null);
    const now = (await client.query<{ now: Date }>(`SELECT NOW() AS now`)).rows[0].now;
    const publishNow = !when || when.getTime() <= now.getTime();
    if (approved) {
      // A new date is a new try: a schedule the job had given up on (schedule_failed_at) is live again.
      await client.query(`UPDATE form_template_versions SET effective_at = $2, schedule_failed_at = NULL, schedule_failure = NULL WHERE id = $1`, [id, when]);
      await audit(client, ctx.actor, "template.schedule", id, { code: row.code, version: row.version, effective_at: when?.toISOString() ?? null, reason, approval_fallback: fallback });
    } else {
      await client.query(
        `UPDATE form_template_versions
         SET approved_by_kind = $2, approved_by_id = $3, approved_at = NOW(), approval_reason = $4, approval_fallback = $5, effective_at = $6
         WHERE id = $1`,
        [id, ctx.actor.role, ctx.actor.id, reason, fallback, when]
      );
      await audit(client, ctx.actor, mode === "schedule" ? "template.schedule" : "template.approve", id, {
        code: row.code,
        version: row.version,
        reason,
        approval_fallback: fallback,
        effective_at: when?.toISOString() ?? null,
        publishes: publishNow ? "now" : "on the effective date",
      });
    }
    if (publishNow) await publishLocked(client, ctx.actor, template, row, { approval_fallback: fallback });
    return versionById(client, id);
  });
}

export const approveVersion = (ctx: Ctx, id: number, decision: Decision) => decide(ctx, id, decision, "approve");
export const scheduleVersion = (ctx: Ctx, id: number, decision: Decision) => decide(ctx, id, decision, "schedule");

/** pending_approval -> draft, with the approver's reason (an approved version waiting for its date is withdrawn too). */
export async function rejectVersion(ctx: Ctx, id: number, reason: unknown): Promise<VersionRow> {
  const text = checkReason(reason);
  return inTransaction(ctx.db, async (client) => {
    const first = await versionById(client, id);
    await findTemplate(client, first.code, true);
    const row = await versionById(client, id, true);
    await approverCheck(client, ctx.actor, row.id);
    if (row.status !== "pending_approval") throw refuse(409, "WRONG_STATUS", `${row.code} v${row.version} is ${row.status.replace("_", " ")}, not awaiting approval.`);
    await client.query(
      `UPDATE form_template_versions
       SET status = 'draft', submitted_at = NULL, approved_by_kind = NULL, approved_by_id = NULL, approved_at = NULL,
           approval_reason = NULL, approval_fallback = FALSE, effective_at = NULL, schedule_failed_at = NULL, schedule_failure = NULL
       WHERE id = $1`,
      [id]
    );
    await audit(client, ctx.actor, "template.reject", id, { code: row.code, version: row.version, reason: text, was_approved: row.approved_at !== null });
    return versionById(client, id);
  });
}

/** The version in force is archived and an archived one published again, approved inline (typed "ROLLBACK <code> v<version>"). */
export async function rollback(
  ctx: Ctx,
  code: string,
  options: { toVersionId: number; reason: unknown; confirmText: unknown; mappings?: unknown }
): Promise<VersionRow> {
  const mappings = checkMappings(options.mappings);
  return inTransaction(ctx.db, async (client) => {
    const template = await findTemplate(client, code, true);
    const target = await versionById(client, options.toVersionId, true);
    if (target.template_id !== template.id) throw refuse(404, "NOT_FOUND", "That version was not found.");
    const fallback = await approverCheck(client, ctx.actor, target.id);
    if (target.status !== "archived") {
      throw refuse(409, "WRONG_STATUS", `Only an archived version can be published again; ${code} v${target.version} is ${target.status.replace("_", " ")}.`);
    }
    const current = await publishedOf(client, template.id);
    if (!current) throw refuse(409, "NOTHING_PUBLISHED", `${code} has no version in force to roll back from.`);
    checkConfirmation(options.confirmText, confirmationText("ROLLBACK", code, target.version));
    const reason = checkReason(options.reason);
    requireReady(target);
    // The mappings of this rollback (current -> target), never those stored when target was first submitted.
    await validateMappings(mappings, current, target);
    requireNoBlock(await publishBlock(client, current, target, new Set(mappings.map((m) => m.from))), target);
    await audit(client, ctx.actor, "template.rollback", target.id, {
      code,
      from_version: current.version,
      to_version: target.version,
      reason,
      approval_fallback: fallback,
      mappings: mappings.map((m) => `${m.from} -> ${m.to ?? "(none)"}`),
    });
    await publishLocked(client, ctx.actor, template, target, { rollback: true, approval_fallback: fallback });
    return versionById(client, target.id);
  });
}

/** Someone told about a form template, in the app (and by push and email where set up): server.ts createNotification. */
export type Recipient = { role: "coordinator" | "director" | "admin"; id: string };
export type Note = { title: string; message: string; link?: string; type?: string; entity?: { type: string; id: string | number } };
export type Tell = (to: Recipient, note: Note) => Promise<void>;

/** The actor of the publish job's own audit rows (audit_log allows only real roles). */
const PUBLISH_JOB: Actor = { role: "admin", id: "system:templates.publish_due" };

/**
 * Why a scheduled publish can no longer go out by itself: another version went out
 * first (STALE), the file or fields are not ready (NOT_READY), or a field in use would
 * be dropped (FIELDS_IN_USE). Only a person can cure these (send it back, give mappings,
 * a new date), so trying again every minute only repeats them (T4 M1).
 */
const FINAL_SCHEDULE_FAILURES: ReadonlySet<string> = new Set(["STALE", "NOT_READY", "FIELDS_IN_USE"]);

/**
 * Gives up on a scheduled publish: marks it (schedule_failed_at, schedule_failure) under
 * the template's lock, with its audit row. Returns the version when this call marked it,
 * null when it was decided meanwhile or another worker marked it first, so it is told once.
 */
async function markScheduleFailed(db: Db, id: number, code: string, reason: string): Promise<VersionRow | null> {
  return inTransaction(db, async (client) => {
    const first = await versionById(client, id);
    await findTemplate(client, first.code, true);
    const row = await versionById(client, id, true);
    if (row.status !== "pending_approval" || row.approved_at === null || row.schedule_failed_at !== null) return null;
    await client.query(`UPDATE form_template_versions SET schedule_failed_at = NOW(), schedule_failure = $2 WHERE id = $1`, [id, reason]);
    await audit(client, PUBLISH_JOB, "template.schedule_failed", id, {
      code,
      version: row.version,
      effective_at: row.effective_at ? new Date(row.effective_at).toISOString() : null,
      reason,
      approved_by: row.approved_by_id,
    });
    return row;
  });
}

/** The approver of a version and every active administrator, once each. */
async function approverAndAdmins(db: Pick<Db, "query">, row: VersionRow): Promise<Recipient[]> {
  const admins = (await db.query<{ admin_id: string }>(`SELECT admin_id FROM system_admins WHERE is_active ORDER BY admin_id`)).rows;
  const out: Recipient[] = [];
  if (row.approved_by_kind === "director" && row.approved_by_id) out.push({ role: "director", id: row.approved_by_id });
  for (const admin of admins) out.push({ role: "admin", id: admin.admin_id });
  if (row.approved_by_kind === "admin" && row.approved_by_id && !admins.some((a) => sameId(a.admin_id, row.approved_by_id))) {
    out.push({ role: "admin", id: row.approved_by_id });
  }
  return out;
}

export type PublishDueResult = {
  published: number[];
  /** Not published this minute, tried again next minute (a database or file read that failed). */
  skipped: { id: number; reason: string }[];
  /** Given up on this run, told once and not tried again until a person decides (T4 M1). */
  failed: { id: number; code: string; reason: string }[];
};

/**
 * The job templates.publish_due (every minute): approved versions whose effective date
 * has come are published, each in its own transaction, by their approver. One that can
 * no longer be published by itself (a newer version went out, it is not ready, a field
 * in use would be dropped) is marked failed and audited, its approver and the active
 * administrators are told once (`tell`), and the job stops trying it; the approver sends
 * it back or gives it a new date. Anything else (the database, a file read) is only
 * logged and tried again next minute.
 */
export async function publishDue(db: Db, options: { tell?: Tell } = {}): Promise<PublishDueResult> {
  const due = (
    await db.query<{ id: number }>(
      `SELECT id FROM form_template_versions
       WHERE status = 'pending_approval' AND approved_at IS NOT NULL AND effective_at <= NOW() AND schedule_failed_at IS NULL
       ORDER BY effective_at, id`
    )
  ).rows;
  const result: PublishDueResult = { published: [], skipped: [], failed: [] };
  for (const { id } of due) {
    try {
      const done = await inTransaction(db, async (client) => {
        const first = await versionById(client, id);
        const template = await findTemplate(client, first.code, true);
        const row = await versionById(client, id, true);
        // Decided meanwhile (published by another worker, sent back, given up on): nothing to do.
        if (
          row.status !== "pending_approval" ||
          row.approved_at === null ||
          row.schedule_failed_at !== null ||
          !row.effective_at ||
          new Date(row.effective_at) > (await client.query<{ now: Date }>(`SELECT NOW() AS now`)).rows[0].now
        ) {
          return false;
        }
        requireReady(row);
        const current = await publishedOf(client, template.id);
        if ((current?.id ?? null) !== row.supersedes_version_id) {
          throw refuse(409, "STALE", "another version was published after it was approved");
        }
        if (current) requireNoBlock(await publishBlock(client, current, row), row);
        const approver: Actor = { role: row.approved_by_kind ?? "director", id: row.approved_by_id ?? "" };
        await publishLocked(client, approver, template, row, { scheduled: true, effective_at: new Date(row.effective_at).toISOString(), approval_fallback: row.approval_fallback });
        return true;
      });
      if (done) result.published.push(id);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (error instanceof TemplateError && FINAL_SCHEDULE_FAILURES.has(error.code)) {
        try {
          const marked = await markScheduleFailed(db, id, error.code, reason);
          if (marked) {
            result.failed.push({ id, code: error.code, reason });
            logger.warn({ versionId: id, code: error.code, reason }, "a scheduled form template version cannot be published; the job stops trying it");
            if (options.tell) await tellScheduleFailed(db, options.tell, marked, reason);
          }
          continue;
        } catch (markError) {
          logger.error({ err: markError, versionId: id }, "a failed scheduled form template version could not be marked");
        }
      }
      result.skipped.push({ id, reason });
      logger.warn({ versionId: id, reason }, "a scheduled form template version was not published");
    }
  }
  return result;
}

/** "2026-12-08 14:30", the Manila date and time of a moment. */
export function manilaWhen(at: Date): string {
  const { date, time } = phClock(at);
  return `${date} ${time.slice(0, 5)}`;
}

/** One notification each to the approver and the administrators; a failure to tell one never stops the others. */
async function tellScheduleFailed(db: Pick<Db, "query">, tell: Tell, row: VersionRow, reason: string): Promise<void> {
  const when = row.effective_at ? manilaWhen(new Date(row.effective_at)) : "its date";
  const note: Note = {
    title: "A scheduled form version did not go out",
    message: `${row.code} v${row.version} was due on ${when} (Manila time) but cannot be published: ${reason}. Send it back to draft or give it a new date.`,
    type: "system",
    entity: { type: "form_template_version", id: row.id },
  };
  for (const to of await approverAndAdmins(db, row)) {
    await tell(to, { ...note, link: to.role === "director" ? "/director/templates" : "/admin/templates" }).catch((err) =>
      logger.warn({ err, versionId: row.id }, "someone could not be told about a failed scheduled form template version")
    );
  }
}

// ---------------------------------------------------------------- reading for the API

// visibleCampuses and sees moved to audience.ts (Task 6), which the notices share.
export { visibleCampuses };

/** Every template the actor's campus covers, with its version in force; admin and Director also see what waits, and how many faculty have read it. */
export async function listTemplates(ctx: Ctx) {
  const db = ctx.db as unknown as Tx;
  const campuses = await visibleCampuses(db, ctx.actor, ctx.scope);
  const staff = isAdmin(ctx.actor) || isDirector(ctx.actor);
  const rows = (
    await db.query<{
      code: string;
      title: string;
      audience: string[];
      campus_id: number | null;
      published: Record<string, unknown> | null;
      drafts: number;
      pending: number;
      told: number;
      acknowledged: number;
    }>(
      `SELECT t.code, t.title, t.audience, t.campus_id,
              (SELECT json_build_object('id', v.id, 'version', v.version, 'psu_revision', v.psu_revision,
                        'psu_revision_date', to_char(v.psu_revision_date, 'YYYY-MM-DD'), 'published_at', v.published_at,
                        'sha256', v.sha256, 'size_bytes', v.size_bytes)
                 FROM form_template_versions v WHERE v.template_id = t.id AND v.status = 'published') AS published,
              (SELECT COUNT(*)::int FROM form_template_versions v WHERE v.template_id = t.id AND v.status = 'draft') AS drafts,
              (SELECT COUNT(*)::int FROM form_template_versions v WHERE v.template_id = t.id AND v.status = 'pending_approval') AS pending,
              -- Task 9: of the faculty told about the version in force (for this time in force), how many
              -- have read it; the same rule as notify.ts acknowledgements().
              (SELECT COUNT(DISTINCT TRIM(n.account_id))::int FROM template_notices n
                 JOIN form_template_versions v ON v.id = n.version_id AND v.status = 'published' AND n.published_at = v.published_at
                WHERE v.template_id = t.id AND n.account_kind = 'faculty' AND n.stage = 'published') AS told,
              (SELECT COUNT(DISTINCT TRIM(a.account_id))::int FROM template_acknowledgements a
                 JOIN form_template_versions v ON v.id = a.version_id AND v.status = 'published'
                WHERE v.template_id = t.id AND a.account_kind = 'faculty' AND a.acknowledged_at >= v.published_at
                  -- Only those told count (T9 N4): someone who gained scope after the publish may read it
                  -- too, but "read by n of m" must never pass m.
                  AND EXISTS (SELECT 1 FROM template_notices n
                               WHERE n.version_id = v.id AND n.published_at = v.published_at AND n.account_kind = 'faculty'
                                 AND n.stage = 'published' AND TRIM(n.account_id) = TRIM(a.account_id))) AS acknowledged
       FROM form_templates t
       WHERE t.campus_id IS NULL OR $1::boolean OR t.campus_id = ANY($2::int[])
       ORDER BY t.code`,
      [campuses === "all", campuses === "all" ? [] : campuses]
    )
  ).rows;
  return rows.map(({ drafts, pending, told, acknowledged, ...row }) => (staff ? { ...row, drafts, pending, told, acknowledged } : row));
}

/**
 * Every version waiting for approval that the actor can see (admin and Director only).
 * Used by GET /api/templates?include=pending so the Director's approvals screen loads in
 * one request instead of one request per pending form.
 */
export async function listPendingVersions(ctx: Ctx) {
  if (!isAdmin(ctx.actor) && !isDirector(ctx.actor)) return [];
  const db = ctx.db as unknown as Tx;
  const campuses = await visibleCampuses(db, ctx.actor, ctx.scope);
  const rows = (
    await db.query<VersionRow>(
      `SELECT ${VERSION_COLUMNS} FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id
       WHERE v.status = 'pending_approval'
         AND (t.campus_id IS NULL OR $1::boolean OR t.campus_id = ANY($2::int[]))
       ORDER BY v.submitted_at ASC NULLS LAST, v.id ASC`,
      [campuses === "all", campuses === "all" ? [] : campuses]
    )
  ).rows;
  if (rows.length === 0) return [];
  const lastFailure = new Map(
    (
      await db.query<{ entity_id: string; at: string; reason: string | null; code: string | null }>(
        `SELECT DISTINCT ON (entity_id) entity_id, created_at AS at, details->>'reason' AS reason, details->>'code' AS code
         FROM audit_log WHERE entity_type = 'form_template_version' AND action = 'template.schedule_failed' AND entity_id = ANY($1::text[])
         ORDER BY entity_id, created_at DESC, id DESC`,
        [rows.map((r) => String(r.id))]
      )
    ).rows.map((r) => [Number(r.entity_id), r])
  );
  return rows.map((row) => ({ ...versionView(row), schedule: scheduleState(row, lastFailure.get(row.id) ?? null) }));
}

/** A template's versions: everything for the admin and the Director; what has been in force for a coordinator. */
export async function listVersions(ctx: Ctx, code: string) {
  const db = ctx.db as unknown as Tx;
  const template = await findTemplate(db, code);
  if (!sees(await visibleCampuses(db, ctx.actor, ctx.scope), template.campus_id)) throw refuse(404, "NOT_FOUND", "That form template was not found.");
  const staff = isAdmin(ctx.actor) || isDirector(ctx.actor);
  const rows = (
    await db.query<VersionRow>(
      `SELECT ${VERSION_COLUMNS} FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id
       WHERE v.template_id = $1 AND ($2::boolean OR v.status IN ('published', 'archived', 'purged'))
       ORDER BY v.uploaded_at DESC, v.id DESC`,
      [template.id, staff]
    )
  ).rows;
  if (!staff) return { template: { code: template.code, title: template.title, campus_id: template.campus_id }, versions: rows.map(versionView) };
  // The last time the publish job gave up on each version's schedule (its audit row), for "cleared".
  const lastFailure = new Map(
    (
      await db.query<{ entity_id: string; at: string; reason: string | null; code: string | null }>(
        `SELECT DISTINCT ON (entity_id) entity_id, created_at AS at, details->>'reason' AS reason, details->>'code' AS code
         FROM audit_log WHERE entity_type = 'form_template_version' AND action = 'template.schedule_failed' AND entity_id = ANY($1::text[])
         ORDER BY entity_id, created_at DESC, id DESC`,
        [rows.map((r) => String(r.id))]
      )
    ).rows.map((r) => [Number(r.entity_id), r])
  );
  return {
    template: { code: template.code, title: template.title, campus_id: template.campus_id },
    versions: rows.map((row) => ({ ...versionView(row), schedule: scheduleState(row, lastFailure.get(row.id) ?? null) })),
    // Task 9: the screens offer the administrator's fallback approval only while no Director is active (D-03).
    director_active: await activeDirectorExists(db),
  };
}

export type ScheduleState = {
  /** scheduled: approved for a later time; failed: the job gave up (only a person can cure it); cleared: it had failed, then was sent back or given a new date. */
  state: "scheduled" | "failed" | "cleared" | null;
  effective_at: string | null;
  failed_at: string | null;
  reason: string | null;
};

/** A version's schedule as the template screen shows it (Task 9; T6 M8). */
function scheduleState(row: VersionRow, lastFailure: { at: string; reason: string | null } | null): ScheduleState {
  if (row.schedule_failed_at) return { state: "failed", effective_at: row.effective_at, failed_at: row.schedule_failed_at, reason: row.schedule_failure };
  if (row.status === "pending_approval" && row.approved_at !== null) return { state: "scheduled", effective_at: row.effective_at, failed_at: null, reason: null };
  if (lastFailure && row.status !== "published" && row.status !== "archived" && row.status !== "purged") {
    return { state: "cleared", effective_at: row.effective_at, failed_at: lastFailure.at, reason: lastFailure.reason };
  }
  return { state: null, effective_at: row.effective_at, failed_at: null, reason: null };
}

/** A version's .docx: the admin and the Director any stored version; others the published and archived ones of a template their campus covers. */
export async function versionFile(ctx: Ctx, code: string, version: string): Promise<{ bytes: Uint8Array; fileName: string; row: VersionRow }> {
  const db = ctx.db as unknown as Tx;
  const row = await findVersion(db, code, version);
  const staff = isAdmin(ctx.actor) || isDirector(ctx.actor);
  const visible = staff || (["published", "archived"].includes(row.status) && sees(await visibleCampuses(db, ctx.actor, ctx.scope), row.campus_id));
  if (!visible) throw refuse(404, "NOT_FOUND", "That version was not found.");
  return { bytes: await storedBytes(row), fileName: `${code} v${row.version}.docx`, row };
}
