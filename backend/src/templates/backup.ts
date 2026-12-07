import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Pool, PoolClient } from "pg";
import { logger } from "../services/logger";
import { bucketStore } from "../services/privateFileStore";
import { inspectDocx } from "./guard";

/*
|--------------------------------------------------------------------------
| THE OFF-SITE COPY OF EVERY FORM TEMPLATE FILE (Plan A Task 5; design A §7)
|--------------------------------------------------------------------------
|
| Made at upload time, not at purge time: right after a version's file is
| stored, an encrypted copy goes to the template backup store and a manifest
| row (form_template_backups) records where, under which key id, and the
| plain file's sha256. form_template_versions.backup_key names the newest copy.
| A copy is never overwritten or deleted by the app: a purged version's copy is
| its only one. Turn on object versioning on the bucket as well (go-live step).
|
| The store, chosen by the server's environment:
|
|   R2_TEMPLATE_BACKUP_BUCKET   a bucket of its own on R2 (or any S3 store).
|                               Its account and keys are R2_TEMPLATE_BACKUP_ACCOUNT_ID,
|                               R2_TEMPLATE_BACKUP_ACCESS_KEY_ID,
|                               R2_TEMPLATE_BACKUP_SECRET_ACCESS_KEY (and
|                               R2_TEMPLATE_BACKUP_ENDPOINT), each falling back to
|                               the R2_* setting of the file store.
|   TEMPLATE_BACKUP_DIR         a directory (tests and local work only). Refused
|                               when NODE_ENV=production (a container's disk is
|                               lost on the next deploy, so a "verified" copy there
|                               would let the purge delete the only file), unless
|                               TEMPLATE_BACKUP_ALLOW_LOCAL=1 says so on purpose
|                               (a warning is logged). The same on any Railway
|                               service (any RAILWAY_ENVIRONMENT* set, staging too).
|                               Refused = not configured.
|   neither                     no backup: uploads still work, the version's
|                               backup is recorded missing (backup_key NULL),
|                               and the purge job refuses to delete its file.
|
| The key: TEMPLATE_BACKUP_KEYS = "id:base64key[,id:base64key...]", each key 32
| random bytes (openssl rand -base64 32). The first encrypts; every one listed
| decrypts, so a key is rotated by putting a new one first and keeping the old
| ones until their copies are no longer needed. Keys are never logged or stored.
|
| Encryption: AES-256-GCM (authenticated), a random 12-byte IV per copy. The
| version's id and sha256 are bound in as additional data, so a copy put in
| place of another version's does not decrypt. The copy's bytes:
|
|   "ITB1" | key id length (1 byte) | key id | IV (12) | tag (16) | ciphertext
|
| A copy is read only from the store it was written to (its manifest row's store
| and location); one in another bucket answers "other_store". The verify job
| (retention.ts) replaces a copy that fails, from the intact primary file, and
| seals a copy under an older key again; the old copy stays (append-only).
|
| verifyBackup = download -> decrypt -> sha256 equal to the version's -> the
| upload guard (inspectDocx) passes. Its answer is recorded on the manifest row
| and in backup_verified_at (NULL again when a check fails). A server with no
| store configured records nothing (it cannot tell).
|
*/

type Db = Pick<Pool, "query" | "connect">;
type Tx = Pick<PoolClient, "query">;

export type BackupTarget = {
  versionId: number;
  code: string;
  version: string;
  sha256: string;
  sourceKey: string;
  /** Who caused the copy (the uploader; a job names itself). */
  actor?: { role: string; id: string };
};

/** Why a backup is missing or failed its check. */
export type BackupReason =
  | "not_configured"
  | "no_backup"
  | "missing"
  | "not_a_backup"
  | "key_unknown"
  | "decrypt_failed"
  | "sha_mismatch"
  | "not_docx"
  | "other_store"
  | "error";

export type BackupCheck = { ok: true } | { ok: false; reason: BackupReason };

class BackupFailure extends Error {
  constructor(readonly reason: BackupReason) {
    super(reason);
  }
}

// ---------------------------------------------------------------- keys

type Keyring = { current: { id: string; key: Buffer }; all: Map<string, Buffer> };

const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;

/** The keys from TEMPLATE_BACKUP_KEYS, or null when unset. Throws (naming the setting, never a value) when malformed. */
export function backupKeyring(env: NodeJS.ProcessEnv = process.env): Keyring | null {
  const text = (env.TEMPLATE_BACKUP_KEYS || "").trim();
  if (!text) return null;
  const all = new Map<string, Buffer>();
  let current: Keyring["current"] | null = null;
  for (const part of text.split(",")) {
    const [id, encoded] = part.trim().split(":");
    const key = Buffer.from((encoded || "").trim(), "base64");
    if (!id || !KEY_ID.test(id.trim()) || key.length !== 32 || all.has(id.trim())) {
      throw new Error("TEMPLATE_BACKUP_KEYS must be id:base64key pairs (32-byte keys, ids of letters, digits, - and _), separated by commas.");
    }
    all.set(id.trim(), key);
    current ??= { id: id.trim(), key };
  }
  return { current: current!, all };
}

const MAGIC = Buffer.from("ITB1", "ascii");
const additionalData = (target: { versionId: number; sha256: string }) => Buffer.from(`form_template_version:${target.versionId}:${target.sha256}`, "utf8");

/** Encrypts a version's file with the current key. Exported for the tests (a copy of another file under the right key). */
export function sealBackup(target: { versionId: number; sha256: string }, bytes: Uint8Array, keyring = backupKeyring()): { blob: Buffer; keyId: string } {
  if (!keyring) throw new BackupFailure("not_configured");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyring.current.key, iv);
  cipher.setAAD(additionalData(target));
  const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
  const id = Buffer.from(keyring.current.id, "ascii");
  return { blob: Buffer.concat([MAGIC, Buffer.from([id.length]), id, iv, cipher.getAuthTag(), body]), keyId: keyring.current.id };
}

/** Decrypts a copy; throws a BackupFailure naming what is wrong. */
function openBackup(blob: Buffer, target: { versionId: number; sha256: string }, keyring: Keyring): Buffer {
  if (blob.length < MAGIC.length + 1 + 12 + 16 || !blob.subarray(0, 4).equals(MAGIC)) throw new BackupFailure("not_a_backup");
  const idLength = blob[4];
  const id = blob.subarray(5, 5 + idLength).toString("ascii");
  const key = keyring.all.get(id);
  if (!key) throw new BackupFailure("key_unknown");
  const at = 5 + idLength;
  if (blob.length < at + 28) throw new BackupFailure("not_a_backup");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(at, at + 12));
    decipher.setAAD(additionalData(target));
    decipher.setAuthTag(blob.subarray(at + 12, at + 28));
    return Buffer.concat([decipher.update(blob.subarray(at + 28)), decipher.final()]);
  } catch {
    throw new BackupFailure("decrypt_failed");
  }
}

// ---------------------------------------------------------------- the store

export type BackupStore = {
  kind: "bucket" | "local";
  location: string;
  /** Writes a new object; never replaces one. */
  put: (key: string, data: Buffer) => Promise<void>;
  get: (key: string) => Promise<Buffer | null>;
};

const OBJECT_KEY = /^templates\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/\d+-[a-f0-9]{16}\.bin$/;

/** A backup store in a directory (tests and local work). Exported for the tests. */
export function localBackupStore(root: string): BackupStore {
  const resolved = path.resolve(root);
  const fileOf = (key: string) => {
    if (!OBJECT_KEY.test(key)) throw new Error("Invalid template backup key.");
    return path.join(resolved, ...key.split("/"));
  };
  return {
    kind: "local",
    location: "local",
    async put(key, data) {
      const file = fileOf(key);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, data, { flag: "wx" });
    },
    async get(key) {
      try {
        return await fs.readFile(fileOf(key));
      } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") return null;
        throw error;
      }
    },
  };
}

let cachedBucket: { signature: string; store: BackupStore } | null = null;

function bucketBackupStore(env: NodeJS.ProcessEnv, bucket: string): BackupStore {
  const pick = (own: string, shared: string) => (env[own] || env[shared] || "").trim();
  const account = pick("R2_TEMPLATE_BACKUP_ACCOUNT_ID", "R2_ACCOUNT_ID");
  const accessKeyId = pick("R2_TEMPLATE_BACKUP_ACCESS_KEY_ID", "R2_ACCESS_KEY_ID");
  const secretAccessKey = pick("R2_TEMPLATE_BACKUP_SECRET_ACCESS_KEY", "R2_SECRET_ACCESS_KEY");
  const endpoint = pick("R2_TEMPLATE_BACKUP_ENDPOINT", "R2_ENDPOINT") || (account ? `https://${account}.r2.cloudflarestorage.com` : "");
  if (!endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error("R2_TEMPLATE_BACKUP_BUCKET is set, but the bucket's account or keys are not (R2_TEMPLATE_BACKUP_* or R2_*).");
  }
  const signature = [bucket, endpoint, accessKeyId, createHash("sha256").update(secretAccessKey).digest("hex")].join("|");
  if (cachedBucket?.signature === signature) return cachedBucket.store;
  const remote = bucketStore({ endpoint, accessKeyId, secretAccessKey, bucket });
  const store: BackupStore = {
    kind: "bucket",
    location: bucket,
    // Keys are unique (version id + 16 random hex), so a put never lands on an existing copy.
    put: (key, data) => remote.save(key, data, "application/octet-stream"),
    get: async (key) => (await remote.read(key))?.buffer ?? null,
  };
  cachedBucket = { signature, store };
  return store;
}

/** A server: NODE_ENV=production, or any Railway environment variable (staging too; review N5, round 3). */
function onServer(env: NodeJS.ProcessEnv): boolean {
  if (env.NODE_ENV === "production") return true;
  return Object.keys(env).some((name) => name.startsWith("RAILWAY_ENVIRONMENT") && Boolean((env[name] || "").trim()));
}

let testStore: BackupStore | null = null;
/** For tests: a stand-in store (a bucket that cannot be read, say); null puts the environment's back. Refused on a server. */
export function useBackupStoreForTests(store: BackupStore | null): void {
  if (onServer(process.env)) throw new Error("useBackupStoreForTests is refused on a server.");
  testStore = store;
}

let warnedLocal = false;
function warnLocalOnce(): void {
  if (warnedLocal) return;
  warnedLocal = true;
  logger.warn("form template backups go to a local directory on a production server (TEMPLATE_BACKUP_ALLOW_LOCAL=1): they are lost with the server's disk");
}

/** The backup store and keys from the environment, read on every use (a test or an operator may change them). */
export function backupSetup(env: NodeJS.ProcessEnv = process.env): { store: BackupStore; keyring: Keyring } | null {
  const bucket = (env.R2_TEMPLATE_BACKUP_BUCKET || "").trim();
  const dir = (env.TEMPLATE_BACKUP_DIR || "").trim();
  if (!bucket && dir && onServer(env)) {
    if (env.TEMPLATE_BACKUP_ALLOW_LOCAL !== "1") {
      throw new Error(
        "TEMPLATE_BACKUP_DIR is refused on a server (production or Railway): a copy on the server's own disk is not a backup. Set R2_TEMPLATE_BACKUP_BUCKET (or TEMPLATE_BACKUP_ALLOW_LOCAL=1 to insist)."
      );
    }
    warnLocalOnce();
  }
  const store = testStore ?? (bucket ? bucketBackupStore(env, bucket) : dir ? localBackupStore(dir) : null);
  const keyring = backupKeyring(env);
  if (!store || !keyring) return null;
  return { store, keyring };
}

/** backupSetup, with a malformed setting logged (never its value) and treated as none. */
function setupOrNull(): ReturnType<typeof backupSetup> {
  try {
    return backupSetup();
  } catch (error) {
    logger.error({ problem: error instanceof Error ? error.message : String(error) }, "the template backup store is misconfigured");
    return null;
  }
}

/** Where a new copy would go now, and under which key id; null when backups are not configured. */
export function currentBackupPlace(): { store: string; location: string; keyId: string } | null {
  const setup = setupOrNull();
  return setup ? { store: setup.store.kind, location: setup.store.location, keyId: setup.keyring.current.id } : null;
}

/** Whether this server can make and read template backups. */
export function backupConfigured(): boolean {
  return setupOrNull() !== null;
}

const segment = (text: string) => text.replace(/[^A-Za-z0-9-]/g, "_").slice(0, 64) || "_";

// ---------------------------------------------------------------- backup, check

/** A copy in the store, read back, decrypted and checked against the version. */
async function checkCopy(
  store: BackupStore,
  keyring: Keyring,
  key: string,
  target: { versionId: number; sha256: string }
): Promise<{ ok: true; bytes: Buffer; keyId: string } | { ok: false; reason: BackupReason }> {
  try {
    const blob = await store.get(key);
    if (!blob) return { ok: false, reason: "missing" };
    const keyId = blob.length > 5 ? blob.subarray(5, 5 + blob[4]).toString("ascii") : "";
    const bytes = openBackup(blob, target, keyring);
    if (createHash("sha256").update(bytes).digest("hex") !== target.sha256) return { ok: false, reason: "sha_mismatch" };
    if (!inspectDocx(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)).ok) return { ok: false, reason: "not_docx" };
    return { ok: true, bytes, keyId };
  } catch (error) {
    if (error instanceof BackupFailure) return { ok: false, reason: error.reason };
    logger.error({ err: error, versionId: target.versionId }, "a form template backup could not be read");
    return { ok: false, reason: "error" };
  }
}

/**
 * Copies a stored version's bytes to the backup store, encrypted, reads the copy back
 * and checks it, then records the manifest row with that check (and an audit row).
 * Only a copy that passed becomes the version's backup_key (review N2); a failed one
 * is on record and the pointer stays where it was. Never throws: a failure is logged
 * and answered, and a version with no good copy keeps its file from the purge job.
 */
export async function backupVersion(db: Db, target: BackupTarget, bytes: Uint8Array): Promise<BackupCheck & { key?: string }> {
  const setup = setupOrNull();
  if (!setup) {
    logger.warn({ versionId: target.versionId }, "form template not backed up: no template backup store or key is configured");
    return { ok: false, reason: "not_configured" };
  }
  try {
    if (createHash("sha256").update(bytes).digest("hex") !== target.sha256) throw new BackupFailure("sha_mismatch");
    const { blob, keyId } = sealBackup(target, bytes, setup.keyring);
    const key = `templates/${segment(target.code)}/${segment(target.version)}/${target.versionId}-${randomBytes(8).toString("hex")}.bin`;
    await setup.store.put(key, blob);
    const check = await checkCopy(setup.store, setup.keyring, key, target);
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO form_template_backups (version_id, store, location, object_key, key_id, sha256, size_bytes, checked_at, check_ok, check_reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8, $9)`,
        [target.versionId, setup.store.kind, setup.store.location, key, keyId, target.sha256, bytes.length, check.ok, check.ok ? null : check.reason]
      );
      if (check.ok) {
        await client.query(`UPDATE form_template_versions SET backup_key = $2, backup_verified_at = NOW() WHERE id = $1`, [target.versionId, key]);
      }
      const actor = target.actor ?? { role: "admin", id: "system:templates.backup" };
      await client.query(
        `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details) VALUES ($1, $2, 'template.backup', 'form_template_version', $3, $4)`,
        [
          actor.role,
          actor.id,
          String(target.versionId),
          JSON.stringify({
            code: target.code,
            version: target.version,
            backup_key: key,
            key_id: keyId,
            store: setup.store.kind,
            sha256: target.sha256,
            verified: check.ok,
            ...(check.ok ? {} : { check_reason: check.reason, current_copy_kept: true }),
          }),
        ]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    if (!check.ok) {
      logger.error({ versionId: target.versionId, reason: check.reason }, "a new form template backup failed its check; the current copy is kept");
      return { ok: false, reason: check.reason };
    }
    return { ok: true, key };
  } catch (error) {
    const reason: BackupReason = error instanceof BackupFailure ? error.reason : "error";
    logger.error({ versionId: target.versionId, reason, err: error instanceof BackupFailure ? undefined : error }, "form template backup failed");
    return { ok: false, reason };
  }
}

/** The version's newest copy, decrypted and checked: its bytes and key id, or why not. Records nothing. */
export async function readBackup(
  db: Pick<Pool, "query"> | Tx,
  versionId: number
): Promise<{ ok: true; bytes: Buffer; key: string; keyId: string; currentKeyId: string } | { ok: false; reason: BackupReason }> {
  const row = (
    await db.query<{ sha256: string | null; backup_key: string | null; store: string | null; location: string | null }>(
      `SELECT v.sha256, v.backup_key, b.store, b.location
       FROM form_template_versions v LEFT JOIN form_template_backups b ON b.object_key = v.backup_key
       WHERE v.id = $1`,
      [versionId]
    )
  ).rows[0];
  if (!row || !row.backup_key || !row.sha256) return { ok: false, reason: "no_backup" };
  const setup = setupOrNull();
  if (!setup) return { ok: false, reason: "not_configured" };
  // Read from where it was written: the same key in another bucket is another object.
  if (row.store !== setup.store.kind || row.location !== setup.store.location) return { ok: false, reason: "other_store" };
  const copy = await checkCopy(setup.store, setup.keyring, row.backup_key, { versionId, sha256: row.sha256 });
  if (!copy.ok) return copy;
  return { ok: true, bytes: copy.bytes, key: row.backup_key, keyId: copy.keyId, currentKeyId: setup.keyring.current.id };
}

/** Writes a check's answer to the manifest row and backup_verified_at (NULL when it failed). */
export async function recordCheck(db: Pick<Pool, "query"> | Tx, versionId: number, check: BackupCheck): Promise<void> {
  // Nothing to record when there is no copy, or no store to look in from this server.
  if (!check.ok && (check.reason === "no_backup" || check.reason === "not_configured")) return;
  await db.query(`UPDATE form_template_versions SET backup_verified_at = CASE WHEN $2 THEN NOW() END WHERE id = $1`, [versionId, check.ok]);
  await db.query(
    `UPDATE form_template_backups b SET checked_at = NOW(), check_ok = $2, check_reason = $3
     FROM form_template_versions v WHERE v.id = $1 AND b.object_key = v.backup_key`,
    [versionId, check.ok, check.ok ? null : check.reason]
  );
}

/**
 * Download -> decrypt -> sha256 equal -> inspectDocx ok. Unless `record` is false (the
 * purge dry run), the answer is written to the manifest row and backup_verified_at.
 */
export async function verifyBackup(db: Pick<Pool, "query"> | Tx, versionId: number, options: { record?: boolean } = {}): Promise<BackupCheck> {
  const read = await readBackup(db, versionId);
  const check: BackupCheck = read.ok ? { ok: true } : { ok: false, reason: read.reason };
  if (options.record !== false) await recordCheck(db, versionId, check);
  return check;
}
