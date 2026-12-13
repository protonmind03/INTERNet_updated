import dotenv from "dotenv";
import { Client } from "pg";
import { buildSsl } from "../services/db";
import { PH_PG_OPTIONS } from "../services/phTime";
import { validatedConnection } from "./migrate";

dotenv.config();

// npm run templates:seed: stores the official form templates' files and puts
// back any that went missing, and reads their fields (templates/seed.ts). The server does the same at
// every start; this is for running it by hand where the file store is
// mounted. Exits 1 when an entry could not be seeded.
async function main() {
  const { connectionString, isLocalDatabase } = validatedConnection();
  // Loaded after dotenv: the file store reads its settings on import.
  const { seedTemplateFiles, describeSeedReport } = await import("../templates/seed");
  const client = new Client({
    connectionString,
    ssl: isLocalDatabase ? false : buildSsl(connectionString),
    options: PH_PG_OPTIONS,
  });
  await client.connect();
  try {
    const report = await seedTemplateFiles(client);
    const lines = describeSeedReport(report);
    for (const line of lines) console.log(line);
    if (lines.length === 0) console.log("Every official form template file is in the store.");
    if (report.problems.length > 0) process.exitCode = 1;
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error("Seeding the form templates failed:", error);
  process.exitCode = 1;
});
