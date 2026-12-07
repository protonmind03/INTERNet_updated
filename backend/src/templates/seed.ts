import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Pool, PoolClient, Client } from "pg";
import type { Express } from "express";
import { inspectDocx } from "./guard";
import { parseFields } from "./fields";
import { readPrivateFile, savePrivateFile, newStoredFileName } from "../services/privateFileStore";

// The files of the official forms (Plan A, Task 2; ruling R1).
//
// Migration 102 seeds version 1.0 of each of the 24 forms with no file:
// source_key, sha256 and size_bytes are NULL. This puts each
// backend/seed-templates/*.docx (MANIFEST.json) in the private file store
// under a random key and fills those columns, matched by code and version.
//
// It runs when the server starts (server.ts), where the file store is
// mounted, and on demand (npm run templates:seed). Not in db:migrate: on
// Railway that runs as the pre-deploy command, in a container without the
// /data volume, so a file written there would be lost while the database
// said it was stored.
//
// For a row that already has its file, it checks the file is really in the
// store. When it is missing and the seed file is the one recorded (same
// sha256), it is stored again under the SAME key: the key is fixed once the
// version has left draft. A different file is never put under the key; that
// is reported. A purged version's file is gone on purpose and is left alone.
// Each file passes the upload guard first, like any uploaded template. One
// bad entry is reported and the rest carry on.
//
// Then (Task 3) each version's field_schema, still NULL for the seeded versions,
// is read from its stored file by the placeholder parser (templates/fields.ts),
// once: the immutability trigger lets NULL become a value exactly once. Only a
// stored file whose sha256 matches the recorded one is read.

export type SeedEntry = { code: string; file: string; version: string };
export type SeedReport = { filled: string[]; restored: string[]; schemas: string[]; problems: string[] };
type Db = Pick<Pool | PoolClient | Client, "query">;

export function seedTemplatesDirectory(): string {
  return path.resolve(process.env.SEED_TEMPLATES_DIR ?? path.resolve(__dirname, "../../seed-templates"));
}

const sha256Of = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function store(bytes: Buffer, key: string): Promise<string> {
  return savePrivateFile({ buffer: bytes, mimetype: DOCX, originalname: key } as Express.Multer.File, key);
}

/** The stored file, or null when the store has none under the key. Other errors are thrown. */
async function storedFile(key: string): Promise<Buffer | null> {
  try {
    return (await readPrivateFile(key)).buffer;
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 404) return null;
    throw error;
  }
}

async function seedOne(db: Db, directory: string, entry: SeedEntry, report: SeedReport): Promise<void> {
  const row = (
    await db.query<{ id: number; status: string; source_key: string | null; sha256: string | null; size_bytes: number | null }>(
      `SELECT v.id, v.status, v.source_key, v.sha256, v.size_bytes
       FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id
       WHERE t.code = $1 AND v.version = $2`,
      [entry.code, entry.version]
    )
  ).rows[0];
  if (!row || row.status === "purged") return;

  const complete = Boolean(row.source_key && row.sha256 && row.size_bytes);
  if (complete) {
    const found = await storedFile(row.source_key!);
    if (found) {
      if (sha256Of(found) !== row.sha256) report.problems.push(`${entry.code} ${entry.version}: the stored file ${row.source_key} does not match its recorded sha256.`);
      return;
    }
  }

  const bytes = await fs.readFile(path.join(directory, path.basename(entry.file)));
  const verdict = inspectDocx(bytes);
  if (!verdict.ok) {
    report.problems.push(`${entry.code} ${entry.version}: ${entry.file} fails the template guard: ${verdict.reason} (${verdict.detail}).`);
    return;
  }
  const sha256 = sha256Of(bytes);
  if (row.sha256 && row.sha256 !== sha256) {
    report.problems.push(
      `${entry.code} ${entry.version}: ${complete ? "the stored file is missing and " : ""}${entry.file} is not the file recorded (sha256 differs); left as it is.`
    );
    return;
  }

  if (complete) {
    await store(bytes, row.source_key!);
    report.restored.push(entry.code);
    return;
  }
  // The key is fixed once set: a file missing under it is stored there again.
  let key = row.source_key;
  if (!key) key = newStoredFileName(entry.file);
  if (!(await storedFile(key))) await store(bytes, key);
  await db.query(
    `UPDATE form_template_versions
     SET source_key = COALESCE(source_key, $2), sha256 = COALESCE(sha256, $3), size_bytes = COALESCE(size_bytes, $4)
     WHERE id = $1`,
    [row.id, key, sha256, bytes.length]
  );
  report.filled.push(entry.code);
}

/** Fills field_schema from the stored file where it is still NULL. */
async function seedSchema(db: Db, entry: SeedEntry, report: SeedReport): Promise<void> {
  const row = (
    await db.query<{ id: number; status: string; source_key: string | null; sha256: string | null; field_schema: unknown }>(
      `SELECT v.id, v.status, v.source_key, v.sha256, v.field_schema
       FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id
       WHERE t.code = $1 AND v.version = $2`,
      [entry.code, entry.version]
    )
  ).rows[0];
  if (!row || row.status === "purged" || row.field_schema !== null || !row.source_key || !row.sha256) return;
  const stored = await storedFile(row.source_key);
  // A missing or different file was reported by the file pass; nothing to read here.
  if (!stored || sha256Of(stored) !== row.sha256) return;
  const schema = parseFields(new Uint8Array(stored.buffer, stored.byteOffset, stored.byteLength));
  const updated = await db.query(
    `UPDATE form_template_versions SET field_schema = $2::jsonb WHERE id = $1 AND field_schema IS NULL`,
    [row.id, JSON.stringify(schema)]
  );
  if (updated.rowCount) report.schemas.push(entry.code);
}

/** Stores the files still missing, puts back any that went missing and reads missing field schemas. Never throws for one entry. */
export async function seedTemplateFiles(db: Db, directory = seedTemplatesDirectory()): Promise<SeedReport> {
  const report: SeedReport = { filled: [], restored: [], schemas: [], problems: [] };
  const ready = (await db.query<{ ok: boolean }>(`SELECT to_regclass('form_template_versions') IS NOT NULL AS ok`)).rows[0];
  if (!ready?.ok) return report;

  const manifest = JSON.parse(await fs.readFile(path.join(directory, "MANIFEST.json"), "utf8")) as SeedEntry[];
  for (const entry of manifest) {
    try {
      await seedOne(db, directory, entry, report);
    } catch (error) {
      report.problems.push(`${entry.code} ${entry.version}: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      await seedSchema(db, entry, report);
    } catch (error) {
      report.problems.push(`${entry.code} ${entry.version}: its fields could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return report;
}

/** One line per outcome, for the server log and the script. */
export function describeSeedReport(report: SeedReport): string[] {
  const lines: string[] = [];
  if (report.filled.length) lines.push(`Stored ${report.filled.length} official form template file(s): ${report.filled.join(", ")}.`);
  if (report.restored.length) lines.push(`Stored again under the same key (the file was missing): ${report.restored.join(", ")}.`);
  if (report.schemas.length) lines.push(`Read the fields of ${report.schemas.length} official form template(s): ${report.schemas.join(", ")}.`);
  for (const problem of report.problems) lines.push(`Form template seeding problem: ${problem}`);
  return lines;
}
