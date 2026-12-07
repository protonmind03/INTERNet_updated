import fs from "node:fs/promises";
import path from "node:path";
import dotenv from "dotenv";
import { Client } from "pg";
import { PH_PG_OPTIONS } from "../services/phTime";

dotenv.config();

export function migrationsDirectory(): string {
  return path.resolve(
    process.env.MIGRATIONS_DIR ?? path.resolve(__dirname, "../../migrations")
  );
}

export async function listApplied(client: Client): Promise<string[]> {
  const result = await client.query<{ filename: string }>(
    "SELECT filename FROM schema_migrations ORDER BY filename"
  );
  return result.rows.map((row) => row.filename);
}

export function validatedConnection(): {
  connectionString: string;
  isLocalDatabase: boolean;
} {
  const connectionString = process.env.DATABASE_PUBLIC_URL;
  if (!connectionString) {
    throw new Error(
      "DATABASE_PUBLIC_URL is required. Configure it in backend/.env."
    );
  }
  if (
    /USER:PASSWORD@HOST:PORT\/DATABASE|replace-with/i.test(
      connectionString
    )
  ) {
    throw new Error(
      "DATABASE_PUBLIC_URL still contains template values. Configure a real local database URL in backend/.env."
    );
  }
  let parsedConnectionString: URL;
  try {
    parsedConnectionString = new URL(connectionString);
  } catch {
    throw new Error(
      "DATABASE_PUBLIC_URL must be a valid PostgreSQL URL. Keep credentials in backend/.env."
    );
  }
  if (
    !["postgres:", "postgresql:"].includes(
      parsedConnectionString.protocol
    ) ||
    !parsedConnectionString.hostname ||
    parsedConnectionString.pathname.length < 2
  ) {
    throw new Error(
      "DATABASE_PUBLIC_URL must include a PostgreSQL scheme, host, and database name."
    );
  }
  const databaseHost = parsedConnectionString.hostname.replace(
    /^\[|\]$/g,
    ""
  );
  const isLocalDatabase = ["localhost", "127.0.0.1", "::1"].includes(
    databaseHost
  );

  return { connectionString, isLocalDatabase };
}

async function migrate() {
  const { connectionString, isLocalDatabase } = validatedConnection();
  const directory = migrationsDirectory();
  const migrationFiles = (await fs.readdir(directory))
    .filter((file) => /^\d+_.+\.sql$/.test(file))
    .sort((left, right) => left.localeCompare(right));

  if (migrationFiles.length === 0) {
    throw new Error(`No SQL migrations found in ${directory}.`);
  }

  const client = new Client({
    connectionString,
    ssl: isLocalDatabase ? false : { rejectUnauthorized: false },
    options: PH_PG_OPTIONS,
  });

  await client.connect();
  try {
    // Track applied migrations so each file runs exactly once. Re-running
    // seed statements (for example the default coordinator account or the
    // initial OJT requirements) would otherwise resurrect records that an
    // administrator had deliberately changed or removed.
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const applied = new Set(await listApplied(client));

    for (const file of migrationFiles) {
      if (applied.has(file)) {
        console.log(`Skipping ${file} (already applied).`);
        continue;
      }
      const sql = await fs.readFile(
        path.join(directory, file),
        "utf8"
      );

      console.log(`Applying ${file}...`);
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations (filename) VALUES ($1)",
          [file]
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${file} failed.`, { cause: error });
      }
      console.log(`Applied ${file}.`);
    }

    // The official forms' files (templates/seed.ts): after the migrations,
    // every time, and a no-op once each seeded version has its file. Loaded
    // here, not at the top: the file store reads its settings on import.
    // A failure (the file store unreachable) does not stop the server from
    // starting: the forms stay without a file, so none can be approved,
    // and the next start tries again.
    try {
      const { seedTemplateFiles } = await import("../templates/seed");
      const filled = await seedTemplateFiles(client);
      if (filled > 0) console.log(`Stored ${filled} official form template file(s).`);
    } catch (error) {
      console.error("Storing the official form template files failed; the next db:migrate tries again:", error);
    }
  } finally {
    await client.end();
  }

  console.log("Database migrations completed.");
}

if (require.main === module) {
  migrate().catch((error: unknown) => {
    console.error("Database migration failed:", error);
    process.exitCode = 1;
  });
}
