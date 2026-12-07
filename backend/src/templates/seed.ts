import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Client } from "pg";
import type { Express } from "express";
import { inspectDocx } from "./guard";
import { newStoredFileName, savePrivateFile } from "../services/privateFileStore";

// The files of the official forms (Plan A, Task 2; ruling R1).
//
// Migration 102 seeds version 1.0 of each of the 24 forms with no file:
// source_key, sha256 and size_bytes are NULL. This puts each
// backend/seed-templates/*.docx (MANIFEST.json) in the private file store
// under a random key and fills those columns, matched by code and version.
// It runs after the migrations on every db:migrate and does nothing once
// every row has its file. Each file passes the upload guard first, like any
// uploaded template.

export type SeedEntry = { code: string; file: string; version: string };

export function seedTemplatesDirectory(): string {
  return path.resolve(process.env.SEED_TEMPLATES_DIR ?? path.resolve(__dirname, "../../seed-templates"));
}

/** Stores the files still missing. Returns how many rows it filled. */
export async function seedTemplateFiles(client: Pick<Client, "query">, directory = seedTemplatesDirectory()): Promise<number> {
  const ready = (await client.query<{ ok: boolean }>(`SELECT to_regclass('form_template_versions') IS NOT NULL AS ok`)).rows[0];
  if (!ready?.ok) return 0;

  const manifest = JSON.parse(await fs.readFile(path.join(directory, "MANIFEST.json"), "utf8")) as SeedEntry[];
  let filled = 0;
  for (const entry of manifest) {
    const row = (
      await client.query<{ id: number; source_key: string | null; sha256: string | null; size_bytes: number | null }>(
        `SELECT v.id, v.source_key, v.sha256, v.size_bytes
         FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id
         WHERE t.code = $1 AND v.version = $2`,
        [entry.code, entry.version]
      )
    ).rows[0];
    if (!row || (row.source_key && row.sha256 && row.size_bytes)) continue;

    const bytes = await fs.readFile(path.join(directory, path.basename(entry.file)));
    const verdict = inspectDocx(bytes);
    if (!verdict.ok) throw new Error(`Seed template ${entry.file} fails the template guard: ${verdict.reason} (${verdict.detail}).`);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (row.sha256 && row.sha256 !== sha256) {
      throw new Error(`Seed template ${entry.file} is not the file recorded for ${entry.code} ${entry.version} (sha256 differs).`);
    }

    let key = row.source_key;
    if (!key) {
      key = newStoredFileName(entry.file);
      await savePrivateFile(
        {
          buffer: bytes,
          mimetype: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          originalname: key,
        } as Express.Multer.File,
        key
      );
    }
    await client.query(
      `UPDATE form_template_versions
       SET source_key = COALESCE(source_key, $2), sha256 = COALESCE(sha256, $3), size_bytes = COALESCE(size_bytes, $4)
       WHERE id = $1`,
      [row.id, key, sha256, bytes.length]
    );
    filled += 1;
  }
  return filled;
}
