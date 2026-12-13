import fs from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import { buildSsl } from "../services/db";
import { PH_PG_OPTIONS } from "../services/phTime";
import {
  listApplied,
  migrationsDirectory,
  validatedConnection,
} from "./migrate";

// Migrations up to this number predate rollback support: they have no down
// files and are never rolled back.
const FIRST_REVERSIBLE_AFTER = 93;

function migrationNumber(filename: string): number {
  return Number(/^(\d+)_/.exec(filename)?.[1] ?? NaN);
}

function parseTarget(argv: string[]): number {
  const index = argv.indexOf("--to");
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value || !/^\d+$/.test(value)) {
    throw new Error("Usage: npm run db:rollback -- --to <NNN>");
  }
  const target = Number(value);
  if (target < FIRST_REVERSIBLE_AFTER) {
    throw new Error(
      "Migrations numbered 093 and below have no down files and cannot be rolled back; --to must be 093 or higher."
    );
  }
  return target;
}

async function rollback() {
  const target = parseTarget(process.argv.slice(2));
  const { connectionString, isLocalDatabase } = validatedConnection();
  const directory = migrationsDirectory();

  const client = new Client({
    connectionString,
    ssl: isLocalDatabase ? false : buildSsl(connectionString),
    options: PH_PG_OPTIONS,
  });
  await client.connect();
  try {
    const toUndo = (await listApplied(client))
      .filter((file) => migrationNumber(file) > target)
      .sort((left, right) => right.localeCompare(left));

    // Check every down file first so a missing one changes nothing.
    const plan: { file: string; sql: string }[] = [];
    const missing: string[] = [];
    for (const file of toUndo) {
      const downFile = path.join(
        directory,
        "down",
        file.replace(/\.sql$/, ".down.sql")
      );
      try {
        plan.push({ file, sql: await fs.readFile(downFile, "utf8") });
      } catch {
        missing.push(path.basename(downFile));
      }
    }
    if (missing.length > 0) {
      throw new Error(
        `Cannot roll back: missing down file(s) ${missing.join(", ")} in ${path.join(directory, "down")}. Nothing was changed.`
      );
    }

    for (const { file, sql } of plan) {
      console.log(`Rolling back ${file}...`);
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("DELETE FROM schema_migrations WHERE filename = $1", [
          file,
        ]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Rollback of ${file} failed.`, { cause: error });
      }
      console.log(`Rolled back ${file}.`);
    }
    if (plan.length === 0) console.log(`Nothing to roll back above ${target}.`);
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  rollback().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    if (error instanceof Error && error.cause) console.error(error.cause);
    process.exitCode = 1;
  });
}
