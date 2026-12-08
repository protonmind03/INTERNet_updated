import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { GetObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { Client, type Pool } from "pg";
import { backupClient, backupSettings, decryptStream, safeDetail } from "../services/backups";
import { emailRoute, sendEmail } from "../services/mailer";

/*
|--------------------------------------------------------------------------
| AUTOMATED BACKUP RESTORE TEST (Plan D Task 9)
|--------------------------------------------------------------------------
|
| Runs weekly (Sunday 03:00 Asia/Manila via pg-boss `backups.restore_test`)
| or manually from the admin Backups screen:
|
|   1. Downloads the latest encrypted daily dump from R2 (or uses a local
|      `dumpPath` in tests), and decrypts it if `.age`.
|   2. Creates a scratch database (`internet_restore_test`), runs
|      `pg_restore --no-owner --no-privileges --exit-on-error`.
|   3. Compares row counts of the 20 largest user tables against the
|      expected manifest.
|   4. Always drops the scratch DB and cleans up temp files.
|   5. Records the result in `backup_runs` (`kind='restore_test'`,
|      `duration_ms`, `status`, `mismatches`, `detail`) and alerts active
|      system admins by email on failure.
|
*/

export type TableManifestEntry = { table: string; count: number };
export type TableMismatch = { table: string; expected: number; actual: number };

export type RestoreAlertMailer = (msg: { to: string; subject: string; text: string }) => Promise<unknown>;

export type RestoreTestOptions = {
  dumpPath?: string;
  manifest?: TableManifestEntry[];
  databaseUrl?: string;
  scratchDbName?: string;
  ageIdentity?: string;
  recordedBy?: string;
  alertMailer?: RestoreAlertMailer;
};

export type RestoreTestResult = {
  id: number;
  ok: boolean;
  durationMs: number;
  tablesChecked: number;
  mismatches: TableMismatch[];
  detail: string;
};

/** Finds pg_dump / pg_restore on PATH or standard Windows Postgres 18 install dir. */
export function findPgBin(tool: "pg_dump" | "pg_restore"): string {
  if (process.platform === "win32") {
    const win18 = `C:\\Program Files\\PostgreSQL\\18\\bin\\${tool}.exe`;
    if (fs.existsSync(win18)) return win18;
  }
  return tool;
}

/** Reads the N largest user tables in `public` (excluding backup_runs) and their exact row counts. */
export async function buildTableManifest(
  pool: Pick<Pool, "query">,
  limit = 20
): Promise<TableManifestEntry[]> {
  const tables = await pool.query<{ tablename: string }>(
    `SELECT c.relname AS tablename
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind = 'r'
       AND c.relname <> 'backup_runs'
     ORDER BY pg_total_relation_size(c.oid) DESC, c.relname ASC
     LIMIT $1`,
    [limit]
  );
  const out: TableManifestEntry[] = [];
  for (const row of tables.rows) {
    const quoted = `"${row.tablename.replace(/"/g, '""')}"`;
    const counted = await pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM public.${quoted}`);
    out.push({ table: row.tablename, count: Number(counted.rows[0]?.cnt ?? 0) });
  }
  return out;
}

function runCommand(bin: string, args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (err) => resolve({ code: 1, stderr: err.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, stderr }));
  });
}

async function withAdminClient<T>(databaseUrl: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const adminUrl = new URL(databaseUrl);
  adminUrl.pathname = "/postgres";
  const client = new Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function alertAdmins(
  pool: Pick<Pool, "query">,
  detail: string,
  durationMs: number,
  alertMailer?: RestoreAlertMailer
): Promise<void> {
  const mailer: RestoreAlertMailer | null =
    alertMailer ??
    (emailRoute() !== null
      ? (msg) => sendEmail({ kind: "account", to: msg.to, subject: msg.subject, text: msg.text })
      : null);
  if (!mailer) return;
  try {
    const admins = await pool.query<{ email: string }>(
      `SELECT email FROM system_admins WHERE is_active = TRUE AND COALESCE(email, '') <> ''`
    );
    for (const admin of admins.rows) {
      await mailer({
        to: admin.email,
        subject: "[INTERNet] Weekly backup restore test FAILED",
        text: [
          "The automated database backup restore test failed.",
          "",
          `Detail: ${detail}`,
          `Duration: ${durationMs} ms`,
          "",
          "See docs/launch/DR-RUNBOOK.md and check the Backups dashboard.",
        ].join("\n"),
      }).catch(() => undefined);
    }
  } catch {
    // Best-effort alert.
  }
}

async function downloadLatestDumpFromR2(tmpDir: string): Promise<{ filePath: string; key: string }> {
  const cfg = backupSettings(process.env);
  if (!cfg || "problem" in cfg) {
    throw new Error(cfg && "problem" in cfg ? cfg.problem : "R2 backup settings are not configured.");
  }
  const client = backupClient(cfg.settings);
  const prefix = `${cfg.settings.prefix}database/daily/`;
  const listed = await client.send(
    new ListObjectsV2Command({ Bucket: cfg.settings.bucket.bucket, Prefix: prefix })
  );
  const objects = (listed.Contents ?? [])
    .filter((o) => o.Key && o.Key.endsWith(".dump.age"))
    .sort((a, b) => (b.Key || "").localeCompare(a.Key || ""));
  if (objects.length === 0 || !objects[0].Key) {
    throw new Error("No encrypted daily database dump found in the backup bucket.");
  }
  const key = objects[0].Key;
  const obj = await client.send(new GetObjectCommand({ Bucket: cfg.settings.bucket.bucket, Key: key }));
  if (!obj.Body) throw new Error("Backup object body was empty.");
  const target = path.join(tmpDir, "latest.dump.age");
  const readable = obj.Body instanceof Readable ? obj.Body : Readable.from(obj.Body as AsyncIterable<Uint8Array>);
  await pipeline(readable, fs.createWriteStream(target));
  return { filePath: target, key };
}

export async function runBackupRestoreTest(
  pool: Pick<Pool, "query">,
  options: RestoreTestOptions = {}
): Promise<RestoreTestResult> {
  const startedAt = Date.now();
  const dbUrl = options.databaseUrl || process.env.DATABASE_PUBLIC_URL || process.env.DATABASE_URL || "";
  const scratchDb = (options.scratchDbName || "internet_restore_test").replace(/[^a-zA-Z0-9_]/g, "_");

  const startedRow = await pool.query<{ id: string }>(
    `INSERT INTO backup_runs (kind, status, recorded_by)
     VALUES ('restore_test', 'running', $1)
     RETURNING id`,
    [options.recordedBy ?? "system"]
  );
  const runId = Number(startedRow.rows[0].id);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "internet-restore-test-"));
  let scratchCreated = false;

  try {
    if (!dbUrl) throw new Error("Database connection URL is not configured.");

    // 1. Obtain dump file (local path or latest R2 object).
    let sourcePath = options.dumpPath;
    let objectKey: string | null = null;
    if (!sourcePath) {
      const dl = await downloadLatestDumpFromR2(tmpDir);
      sourcePath = dl.filePath;
      objectKey = dl.key;
    }
    if (!fs.existsSync(sourcePath)) {
      throw new Error("Backup dump file does not exist.");
    }

    // 2. Decrypt if .age
    let plainDumpPath = sourcePath;
    if (sourcePath.toLowerCase().endsWith(".age")) {
      const identity = options.ageIdentity || process.env.BACKUP_RESTORE_AGE_IDENTITY || "";
      if (!identity.trim()) {
        throw new Error("BACKUP_RESTORE_AGE_IDENTITY is required to decrypt .age backups.");
      }
      plainDumpPath = path.join(tmpDir, "decrypted.dump");
      const plainStream = await decryptStream(fs.createReadStream(sourcePath), identity.trim());
      await pipeline(plainStream, fs.createWriteStream(plainDumpPath));
    }

    // 3. Build expected manifest if caller didn't pass one
    const manifest = options.manifest ?? (await buildTableManifest(pool, 20));

    // 4. Create scratch database
    await withAdminClient(dbUrl, async (admin) => {
      await admin.query(`DROP DATABASE IF EXISTS "${scratchDb}" WITH (FORCE)`);
      await admin.query(`CREATE DATABASE "${scratchDb}"`);
    });
    scratchCreated = true;

    // 5. Run pg_restore into scratch DB
    const scratchUrl = new URL(dbUrl);
    scratchUrl.pathname = `/${scratchDb}`;
    const pgRestore = findPgBin("pg_restore");
    const restored = await runCommand(pgRestore, [
      "--no-owner",
      "--no-privileges",
      "--exit-on-error",
      "-d",
      scratchUrl.toString(),
      plainDumpPath,
    ]);
    if (restored.code !== 0) {
      throw new Error(`pg_restore failed: ${restored.stderr.trim().slice(0, 220) || "non-zero exit"}`);
    }

    // 6. Verify row counts of the manifest tables in scratch DB
    const mismatches: TableMismatch[] = [];
    const scratchClient = new Client({ connectionString: scratchUrl.toString() });
    await scratchClient.connect();
    try {
      for (const entry of manifest) {
        const quoted = `"${entry.table.replace(/"/g, '""')}"`;
        const counted = await scratchClient.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM public.${quoted}`);
        const actual = Number(counted.rows[0]?.cnt ?? 0);
        if (actual !== entry.count) {
          mismatches.push({ table: entry.table, expected: entry.count, actual });
        }
      }
    } finally {
      await scratchClient.end();
    }

    const durationMs = Date.now() - startedAt;
    const ok = mismatches.length === 0;
    const detail = ok
      ? `Restored and verified ${manifest.length} tables in ${durationMs} ms.`
      : `Row count mismatch in ${mismatches.length} of ${manifest.length} tables.`;

    await pool.query(
      `UPDATE backup_runs
       SET status = $2, finished_at = NOW(), duration_ms = $3, mismatches = $4::jsonb, detail = $5, object_key = COALESCE($6, object_key)
       WHERE id = $1`,
      [runId, ok ? "ok" : "failed", durationMs, JSON.stringify(mismatches), detail, objectKey]
    );

    if (!ok) {
      await alertAdmins(pool, detail, durationMs, options.alertMailer);
    }

    return { id: runId, ok, durationMs, tablesChecked: manifest.length, mismatches, detail };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const detail = safeDetail(err);
    await pool
      .query(
        `UPDATE backup_runs SET status = 'failed', finished_at = NOW(), duration_ms = $2, detail = $3 WHERE id = $1`,
        [runId, durationMs, detail]
      )
      .catch(() => undefined);
    await alertAdmins(pool, detail, durationMs, options.alertMailer);
    return { id: runId, ok: false, durationMs, tablesChecked: 0, mismatches: [], detail };
  } finally {
    if (scratchCreated && dbUrl) {
      await withAdminClient(dbUrl, async (admin) => {
        await admin.query(`DROP DATABASE IF EXISTS "${scratchDb}" WITH (FORCE)`);
      }).catch(() => undefined);
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
