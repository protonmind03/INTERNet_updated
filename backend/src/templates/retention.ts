import { createHash } from "node:crypto";
import type { Express } from "express";
import { logger } from "../services/logger";
import { phSql } from "../services/phTime";
import { deletePrivateFile, readPrivateFile, savePrivateFile } from "../services/privateFileStore";
import { backupConfigured, backupVersion, currentBackupPlace, readBackup, recordCheck, verifyBackup, type BackupReason } from "./backup";
import {
  audit,
  checkReason,
  createDraft,
  findTemplate,
  inTransaction,
  openRowsPinnedTo,
  prepareFile,
  refuse,
  requireAdmin,
  retentionDays,
  versionById,
  type Actor,
  type Ctx,
  type Db,
  type Tx,
  type VersionRow,
} from "./lifecycle";

/*
|--------------------------------------------------------------------------
| RETENTION, PURGE AND RESTORE OF FORM TEMPLATE VERSIONS (Plan A Task 5; design A §7)
|--------------------------------------------------------------------------
|
| An archived version is kept until purge_after (archived Manila date + the template's
| retention_days, or the template_retention_days setting: 7 to 365, default 30),
| then the purge job deletes its file from the primary store. Only after its
| backup is verified (backup.ts: download, decrypt, sha256 equal, a real .docx),
| never under a legal hold, never while open rows are pinned to it. Any failure:
| skipped, the admins are told (server.ts), the file stays. A purged version keeps
| its row, its source_key (ledger M3) and its backup.
|
|   purgeDue        the job templates.purge (daily 02:30 Manila); dryRun lists
|                   what would go and changes nothing (purgePreview: the
|                   admin's screen, GET /api/templates/purge-preview)
|   verifyBackups   the job templates.backup_verify (daily 03:00 Manila): backs up
|                   what has no copy yet (a seeded file, an upload made while the
|                   store was down) and checks every copy, purged versions' too.
|                   A copy that fails (missing, corrupt, a retired key, another
|                   bucket; never a read error or a guard failure, which a new
|                   copy would repeat) is replaced from the primary file when
|                   that is still the recorded one, and the pointer moves only
|                   to a new copy that passed its check. A new copy that failed
|                   is not tried again for 7 days unless the store, its place or
|                   the current key changed (review R1), whether or not the
|                   version had a copy before; a good copy under an older key is sealed
|                   again with the current key (from itself, so a purged
|                   version's only copy moves too). Old copies are never deleted.
|   backupAlerts    which (version, reason) the admins have not been told yet,
|                   and which conditions cleared: told once, not every night
|   restore         from the backup, as a new draft (same bytes, same sha256) or,
|                   for a purged version, as itself archived again (same key)
|   settings        retention (global and per template) and the legal hold, by the
|                   IT Administrator only. Shortening a retention, or lifting a
|                   hold, needs a reason. Every change is audited, and archived
|                   versions' deletion dates follow the new rule.
|
| Two replicas: pg-boss sends each scheduled job once; each purge re-reads the
| version under the template's row lock, so two runs never purge one version
| twice, and deleting a file that is already gone is not an error.
|
*/

/** The actor named in the audit rows of the jobs (audit_log allows only real roles). */
const PURGE_JOB: Actor = { role: "admin", id: "system:templates.purge" };
const VERIFY_JOB: Actor = { role: "admin", id: "system:templates.backup_verify" };

export type SkipReason = BackupReason | "legal_hold" | "in_use" | "changed";
export type PurgeResult = { purged: number[]; skipped: { id: number; reason: SkipReason }[] };

/** Archived versions whose deletion date has come (Manila date), oldest first. */
async function dueVersions(db: Pick<Db, "query">): Promise<{ id: number; code: string; legal_hold: boolean }[]> {
  return (
    await db.query<{ id: number; code: string; legal_hold: boolean }>(
      `SELECT v.id, t.code, t.legal_hold FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id
       WHERE v.status = 'archived' AND v.purge_after IS NOT NULL AND v.purge_after <= ${phSql.today}
       ORDER BY v.purge_after, v.id`
    )
  ).rows;
}

/**
 * The purge: for each due version, legal hold -> open rows -> verify the backup ->
 * (not dry run) purged in one transaction with its audit row -> then the primary
 * file deleted. dryRun answers the same lists and writes nothing.
 */
export async function purgeDue(db: Db, options: { dryRun: boolean }): Promise<PurgeResult> {
  const result: PurgeResult = { purged: [], skipped: [] };
  for (const due of await dueVersions(db)) {
    try {
      if (due.legal_hold) {
        result.skipped.push({ id: due.id, reason: "legal_hold" });
        continue;
      }
      // The dry run (the admin's preview) keeps what open rows use, as the real run does under the
      // lock below; checked before the backup, so a kept version costs no read of its copy (T9 N1).
      if (options.dryRun && Object.keys(await openRowsPinnedTo(db as unknown as Tx, due.id)).length) {
        result.skipped.push({ id: due.id, reason: "in_use" });
        continue;
      }
      const check = await verifyBackup(db, due.id, { record: !options.dryRun });
      if (!check.ok) {
        result.skipped.push({ id: due.id, reason: check.reason });
        continue;
      }
      if (options.dryRun) {
        result.purged.push(due.id);
        continue;
      }
      const outcome = await inTransaction(db, async (client): Promise<{ purged: string | null } | { skip: SkipReason }> => {
        const template = await findTemplate(client, due.code, true);
        const row = await versionById(client, due.id, true);
        const stillDue = (
          await client.query<{ ok: boolean }>(`SELECT ($1::date <= ${phSql.today}) AS ok`, [row.purge_after])
        ).rows[0].ok;
        if (row.status !== "archived" || !row.purge_after || !stillDue || template.legal_hold || !row.backup_verified_at) return { skip: "changed" };
        // Under the lock: a row reopened on this version since the job started keeps its file (M5).
        if (Object.keys(await openRowsPinnedTo(client, row.id)).length) return { skip: "in_use" };
        await client.query(`UPDATE form_template_versions SET status = 'purged', purged_at = NOW() WHERE id = $1`, [row.id]);
        const backup = (
          await client.query<{ key_id: string; store: string }>(`SELECT key_id, store FROM form_template_backups WHERE object_key = $1`, [row.backup_key])
        ).rows[0];
        await audit(client, PURGE_JOB, "template.purge", row.id, {
          code: row.code,
          version: row.version,
          sha256: row.sha256,
          purge_after: row.purge_after,
          backup_key: row.backup_key,
          backup_key_id: backup?.key_id ?? null,
          backup_store: backup?.store ?? null,
          backup_verified_at: row.backup_verified_at,
        });
        return { purged: row.source_key };
      });
      if ("skip" in outcome) {
        result.skipped.push({ id: due.id, reason: outcome.skip });
        continue;
      }
      const sourceKey = outcome.purged;
      result.purged.push(due.id);
      // After the commit: a file that cannot be deleted lingers (logged), never one lost.
      if (sourceKey) {
        await deletePrivateFile(sourceKey).catch((err) => logger.warn({ err, versionId: due.id }, "a purged form template file could not be deleted"));
      }
    } catch (error) {
      logger.error({ err: error, versionId: due.id }, "form template purge failed for one version");
      result.skipped.push({ id: due.id, reason: "error" });
    }
  }
  return result;
}

const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The primary store's bytes of a version, or null when missing or not the recorded file. */
async function primaryBytes(sourceKey: string, sha256: string): Promise<Buffer | null> {
  try {
    const { buffer } = await readPrivateFile(sourceKey);
    return sha256Of(buffer) === sha256 ? buffer : null;
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 404) return null;
    throw error;
  }
}

export type VerifyReport = {
  configured: boolean;
  backedUp: number[];
  rebackedUp: number[];
  rekeyed: number[];
  verified: number[];
  failed: { id: number; reason: string }[];
};

/** Why a copy fails that a new copy of the intact primary file cures. */
const CURABLE: ReadonlySet<string> = new Set(["missing", "not_a_backup", "decrypt_failed", "sha_mismatch", "key_unknown", "other_store"]);

type Stored = { id: number; code: string; version: string; status: string; source_key: string | null; sha256: string };

const RETRY_AFTER_DAYS = 7;

/**
 * The reason of the version's last new copy when it failed and trying again now would
 * only repeat it (review R1): the newest manifest row is not the current copy, failed
 * its check, was made in the same store, place and key as now, less than 7 days ago.
 * Null when a new attempt may be made.
 */
async function recentFailedAttempt(db: Pick<Db, "query">, versionId: number): Promise<string | null> {
  const place = currentBackupPlace();
  if (!place) return null;
  const last = (
    await db.query<{ current: boolean; check_ok: boolean | null; check_reason: string | null; store: string; location: string; key_id: string; recent: boolean }>(
      `SELECT (b.object_key IS NOT DISTINCT FROM v.backup_key) AS current, b.check_ok, b.check_reason, b.store, b.location, b.key_id,
              b.created_at > NOW() - make_interval(days => $2::int) AS recent
       FROM form_template_backups b JOIN form_template_versions v ON v.id = b.version_id
       WHERE b.version_id = $1 ORDER BY b.id DESC LIMIT 1`,
      [versionId, RETRY_AFTER_DAYS]
    )
  ).rows[0];
  if (!last || last.current || last.check_ok !== false || !last.recent) return null;
  if (last.store !== place.store || last.location !== place.location || last.key_id !== place.keyId) return null;
  return last.check_reason ?? "error";
}

/**
 * A new copy (new object, new manifest row; backup_key moves to it only if it passed).
 * The old copy stays. Not made while a failed attempt in the same place is under 7 days old.
 */
async function backUpAgain(db: Db, row: Stored, bytes: Uint8Array): Promise<{ ok: true } | { ok: false; reason: string }> {
  const waiting = await recentFailedAttempt(db, row.id);
  if (waiting) return { ok: false, reason: waiting };
  return backupVersion(
    db,
    { versionId: row.id, code: row.code, version: row.version, sha256: row.sha256, sourceKey: row.source_key ?? "", actor: VERIFY_JOB },
    bytes
  );
}

const asBytes = (buffer: Buffer) => new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);

/**
 * The job templates.backup_verify: every version with a file and no copy is backed up
 * (from its primary file, if that is still the recorded one); every copy is checked.
 * A failed copy is replaced from the intact primary; a good copy under an older key is
 * sealed again with the current one. Does nothing on a server with no backup store.
 */
export async function verifyBackups(db: Db): Promise<VerifyReport> {
  const report: VerifyReport = { configured: backupConfigured(), backedUp: [], rebackedUp: [], rekeyed: [], verified: [], failed: [] };
  if (!report.configured) return report;
  const rows = (
    await db.query<Stored & { backup_key: string | null }>(
      `SELECT v.id, t.code, v.version, v.status, v.source_key, v.sha256, v.backup_key
       FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id
       WHERE v.sha256 IS NOT NULL AND (v.backup_key IS NOT NULL OR (v.source_key IS NOT NULL AND v.status <> 'purged'))
       ORDER BY v.id`
    )
  ).rows;
  for (const row of rows) {
    try {
      if (!row.backup_key) {
        const bytes = row.source_key ? await primaryBytes(row.source_key, row.sha256) : null;
        if (!bytes) {
          report.failed.push({ id: row.id, reason: "the primary file is missing or not the recorded one" });
          continue;
        }
        const made = await backUpAgain(db, row, asBytes(bytes));
        if (made.ok) report.backedUp.push(row.id);
        else report.failed.push({ id: row.id, reason: made.reason });
        continue;
      }
      const read = await readBackup(db, row.id);
      if (read.ok) {
        await recordCheck(db, row.id, { ok: true });
        if (read.keyId === read.currentKeyId) {
          report.verified.push(row.id);
          continue;
        }
        // Good, but under an older key: sealed again from its own (checked) bytes.
        const made = await backUpAgain(db, row, asBytes(read.bytes));
        if (made.ok) report.rekeyed.push(row.id);
        else report.failed.push({ id: row.id, reason: made.reason });
        continue;
      }
      await recordCheck(db, row.id, { ok: false, reason: read.reason });
      // Only a failure of the copy itself is cured by a new one (review N1). A read error
      // (say, write-only credentials) or a file the guard no longer passes would fail the
      // new copy the same way, every night: reported, nothing written.
      if (!CURABLE.has(read.reason)) {
        report.failed.push({ id: row.id, reason: read.reason });
        continue;
      }
      const primary = row.status !== "purged" && row.source_key ? await primaryBytes(row.source_key, row.sha256) : null;
      if (!primary) {
        report.failed.push({ id: row.id, reason: read.reason });
        continue;
      }
      const made = await backUpAgain(db, row, asBytes(primary));
      if (made.ok) report.rebackedUp.push(row.id);
      else report.failed.push({ id: row.id, reason: made.reason });
    } catch (error) {
      logger.error({ err: error, versionId: row.id }, "a form template backup could not be checked or made");
      report.failed.push({ id: row.id, reason: "error" });
    }
  }
  return report;
}

/** Reasons that are not a backup problem: never told to the admins. */
const NOT_ALERTED = new Set(["changed", "legal_hold", "in_use"]);

/**
 * Which problems the admins have not been told about yet, and which conditions have
 * cleared (M6). form_template_versions.backup_alert remembers the reason last told and
 * backup_alert_by the job that told it; each change is one conditional UPDATE under the
 * row's lock, so two replicas never both tell.
 *
 * The two jobs see one missing backup under two reasons (the purge: 'no_backup'; the
 * check: why its new copy failed), so they never take turns telling it (T5 N3):
 *   - the purge ("purge") tells a problem only when none is on record, and never
 *     overwrites one;
 *   - the backup check ("verify") takes over a problem the purge told without telling it
 *     again, and tells a change of its own reason (M6) as before.
 * Either job clears it once the version is healthy.
 */
export async function backupAlerts(
  db: Pick<Db, "query">,
  problems: { id: number; reason: string }[],
  healthy: number[],
  by: "purge" | "verify" = "verify"
): Promise<{ raised: { id: number; reason: string }[]; cleared: number[] }> {
  const raised: { id: number; reason: string }[] = [];
  for (const problem of problems) {
    if (NOT_ALERTED.has(problem.reason)) continue;
    if (by === "purge") {
      const told = await db.query(
        `UPDATE form_template_versions SET backup_alert = $2, backup_alert_by = 'purge' WHERE id = $1 AND backup_alert IS NULL`,
        [problem.id, problem.reason]
      );
      if (told.rowCount) raised.push({ id: problem.id, reason: problem.reason });
      continue;
    }
    const changed = await db.query<{ was: string | null; was_by: string | null }>(
      `WITH old AS (SELECT id, backup_alert, backup_alert_by FROM form_template_versions WHERE id = $1 FOR UPDATE)
       UPDATE form_template_versions v SET backup_alert = $2, backup_alert_by = 'verify'
         FROM old
        WHERE v.id = old.id AND (old.backup_alert IS DISTINCT FROM $2 OR old.backup_alert_by IS DISTINCT FROM 'verify')
       RETURNING old.backup_alert AS was, old.backup_alert_by AS was_by`,
      [problem.id, problem.reason]
    );
    const before = changed.rows[0];
    // A problem the purge already told is the same missing backup: taken over quietly.
    if (before && (before.was === null || before.was_by !== "purge")) raised.push({ id: problem.id, reason: problem.reason });
  }
  const cleared = healthy.length
    ? (
        await db.query<{ id: number }>(
          `UPDATE form_template_versions SET backup_alert = NULL, backup_alert_by = NULL WHERE id = ANY($1::int[]) AND backup_alert IS NOT NULL RETURNING id`,
          [healthy]
        )
      ).rows.map((r) => r.id)
    : [];
  return { raised, cleared: cleared.sort((x, y) => x - y) };
}

// ---------------------------------------------------------------- restore

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** The backup of a version, or a 409 saying why it cannot be used. */
async function backupBytesOf(db: Tx, row: VersionRow): Promise<{ bytes: Buffer; key: string }> {
  const read = await readBackup(db, row.id);
  if (read.ok) return { bytes: read.bytes, key: read.key };
  if (read.reason === "no_backup") throw refuse(409, "NO_BACKUP", `${row.code} v${row.version} has no backup to restore from.`);
  if (read.reason === "not_configured") throw refuse(409, "NO_BACKUP_STORE", "This server has no template backup store configured.");
  throw refuse(409, "BACKUP_FAILED", `The backup of ${row.code} v${row.version} did not pass its check (${read.reason}).`, { reason: read.reason });
}

/**
 * Restore from backup (design A §7): `draft` makes a new draft of the backed-up bytes
 * (same sha256; it names the version it came from, so whoever made that version and
 * never got it approved stays one of its makers); `archived` brings a purged version
 * back as itself, its file put back under its own key, kept for another retention.
 */
export async function restoreFromBackup(ctx: Ctx, versionId: number, as: unknown, reason: unknown): Promise<VersionRow> {
  requireAdmin(ctx.actor);
  if (as !== "draft" && as !== "archived") throw refuse(400, "BAD_RESTORE", 'Restore as "draft" or "archived".');
  const text = checkReason(reason);
  const db = ctx.db as unknown as Tx;
  const row = await versionById(db, versionId);

  if (as === "draft") {
    if (row.status !== "archived" && row.status !== "purged") {
      throw refuse(409, "WRONG_STATUS", `Only an archived or purged version is restored from its backup; ${row.code} v${row.version} is ${row.status.replace("_", " ")}.`);
    }
    const { bytes, key } = await backupBytesOf(db, row);
    const prepared = await prepareFile(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    if (prepared.sha256 !== row.sha256) throw refuse(409, "BACKUP_FAILED", "The restored file would not be byte for byte the backed-up one.");
    return createDraft(ctx, row.code, prepared, {
      changeSummary: `Restored from the backup of v${row.version}: ${text}`,
      editedFrom: row.id,
      action: "template.restore",
      details: { as: "draft", from_version: row.version, from_version_id: row.id, backup_key: key, reason: text },
    });
  }

  if (row.status === "archived") {
    if (row.source_key && row.sha256 && (await primaryBytes(row.source_key, row.sha256))) {
      throw refuse(409, "NOT_PURGED", `${row.code} v${row.version} is archived and its file is in the store; there is nothing to restore.`);
    }
  } else if (row.status !== "purged") {
    throw refuse(409, "WRONG_STATUS", `Only a purged version is restored as archived; ${row.code} v${row.version} is ${row.status.replace("_", " ")}.`);
  }
  if (!row.source_key) throw refuse(409, "NO_BACKUP", `${row.code} v${row.version} has no file key to restore under.`);
  const { bytes, key } = await backupBytesOf(db, row);
  // The key is fixed once a version leaves draft: the file goes back under it.
  if (!(await primaryBytes(row.source_key, row.sha256!))) {
    await deletePrivateFile(row.source_key).catch(() => undefined);
    await savePrivateFile({ buffer: bytes, mimetype: DOCX, originalname: row.source_key } as Express.Multer.File, row.source_key);
  }
  return inTransaction(ctx.db, async (client) => {
    const template = await findTemplate(client, row.code, true);
    const locked = await versionById(client, row.id, true);
    if (locked.status !== "purged" && locked.status !== "archived") {
      throw refuse(409, "CONFLICT", "Someone else changed this version at the same moment. Reload and try again.");
    }
    const days = await retentionDays(client, template.retention_days);
    await client.query(
      `UPDATE form_template_versions SET status = 'archived', purged_at = NULL, purge_after = ${phSql.today} + $2::int WHERE id = $1`,
      [row.id, days]
    );
    await audit(client, ctx.actor, "template.restore", row.id, {
      as: "archived",
      code: row.code,
      version: row.version,
      was: locked.status,
      backup_key: key,
      sha256: row.sha256,
      retention_days: days,
      reason: text,
    });
    return versionById(client, row.id);
  });
}

// ---------------------------------------------------------------- the next purge, as a dry run (Task 9)

/**
 * What the next purge would remove and what it would keep (with why), for the IT
 * Administrator's screen: purgeDue's dry run, which writes nothing.
 */
export async function purgePreview(ctx: Ctx) {
  requireAdmin(ctx.actor);
  const result = await purgeDue(ctx.db, { dryRun: true });
  const ids = [...result.purged, ...result.skipped.map((s) => s.id)];
  const rows = new Map(
    (
      await ctx.db.query<{ id: number; code: string; title: string; version: string; purge_after: string | null }>(
        `SELECT v.id, t.code, t.title, v.version, to_char(v.purge_after, 'YYYY-MM-DD') AS purge_after
         FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id WHERE v.id = ANY($1::int[])`,
        [ids]
      )
    ).rows.map((row) => [row.id, row])
  );
  return {
    backup_configured: backupConfigured(),
    would_remove: result.purged.flatMap((id) => (rows.has(id) ? [rows.get(id)!] : [])),
    kept: result.skipped.flatMap((s) => (rows.has(s.id) ? [{ ...rows.get(s.id)!, reason: s.reason }] : [])),
  };
}

// ---------------------------------------------------------------- backups list

/** The backup manifest, newest first, optionally for one template (and version). IT Administrator only. */
export async function searchBackups(ctx: Ctx, filter: { code?: unknown; version?: unknown }) {
  requireAdmin(ctx.actor);
  const code = typeof filter.code === "string" && filter.code.trim() ? filter.code.trim() : null;
  const version = typeof filter.version === "string" && filter.version.trim() ? filter.version.trim() : null;
  return (
    await ctx.db.query(
      `SELECT b.id, b.version_id, t.code, t.title, v.version, v.status, v.psu_revision, b.sha256, b.size_bytes, b.store, b.location,
              b.object_key, b.key_id, b.created_at, b.checked_at, b.check_ok, b.check_reason,
              (b.object_key = v.backup_key) AS current, to_char(v.purge_after, 'YYYY-MM-DD') AS purge_after, v.purged_at
       FROM form_template_backups b
       JOIN form_template_versions v ON v.id = b.version_id
       JOIN form_templates t ON t.id = v.template_id
       WHERE ($1::text IS NULL OR t.code = $1) AND ($2::text IS NULL OR v.version = $2)
       ORDER BY b.created_at DESC, b.id DESC
       LIMIT 500`,
      [code, version]
    )
  ).rows;
}

// ---------------------------------------------------------------- settings

const MIN_DAYS = 7;
const MAX_DAYS = 365;

function checkDays(value: unknown, allowNull: boolean): number | null {
  if (value === null && allowNull) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_DAYS || value > MAX_DAYS) {
    throw refuse(400, "BAD_RETENTION", `Retention is a whole number of days from ${MIN_DAYS} to ${MAX_DAYS}${allowNull ? " (or null for the default)" : ""}.`);
  }
  return value;
}

/** A reason that is optional: checked when given. */
function optionalReason(reason: unknown): string | null {
  return typeof reason === "string" && reason.trim() ? checkReason(reason) : null;
}

async function settingAudit(db: Tx, actor: Actor, action: string, entityType: string, entityId: string, details: Record<string, unknown>) {
  await db.query(
    `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details) VALUES ($1, $2, $3, $4, $5, $6)`,
    [actor.role, actor.id, action, entityType, entityId, JSON.stringify(details)]
  );
}

/** Archived versions' deletion dates, again from their archive date and the retention now in force. Returns how many moved. */
async function reschedule(db: Tx, templateId: number | null): Promise<number> {
  const moved = await db.query(
    `UPDATE form_template_versions v
        SET purge_after = ${phSql.date("v.archived_at")}
                          + COALESCE(t.retention_days, (SELECT value::int FROM ojt_settings WHERE key = 'template_retention_days'), 30)
       FROM form_templates t
      WHERE t.id = v.template_id AND v.status = 'archived' AND v.purge_after IS NOT NULL AND v.archived_at IS NOT NULL
        AND ($1::int IS NULL AND t.retention_days IS NULL OR t.id = $1::int)
        AND v.purge_after IS DISTINCT FROM ${phSql.date("v.archived_at")}
                          + COALESCE(t.retention_days, (SELECT value::int FROM ojt_settings WHERE key = 'template_retention_days'), 30)`,
    [templateId]
  );
  return moved.rowCount ?? 0;
}

export async function templateSettings(ctx: Ctx) {
  requireAdmin(ctx.actor);
  const db = ctx.db as unknown as Tx;
  return {
    retention_days: await retentionDays(db, null),
    retention_limits: { min: MIN_DAYS, max: MAX_DAYS },
    backup_configured: backupConfigured(),
    templates: (
      await db.query(`SELECT code, title, retention_days, legal_hold FROM form_templates ORDER BY code`)
    ).rows,
  };
}

/** template_retention_days: shorter needs a reason; audited; deletion dates follow. */
export async function setDefaultRetention(ctx: Ctx, body: { retentionDays?: unknown; reason?: unknown }) {
  requireAdmin(ctx.actor);
  const days = checkDays(body.retentionDays, false)!;
  return inTransaction(ctx.db, async (client) => {
    await client.query(`SELECT 1 FROM ojt_settings WHERE key = 'template_retention_days' FOR UPDATE`);
    const from = await retentionDays(client, null);
    const reason = days < from ? checkReason(body.reason) : optionalReason(body.reason);
    if (days !== from) {
      await client.query(
        `INSERT INTO ojt_settings (key, value, updated_by, updated_at) VALUES ('template_retention_days', $1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [String(days), ctx.actor.id]
      );
      const rescheduled = await reschedule(client, null);
      await settingAudit(client, ctx.actor, "template.retention", "ojt_setting", "template_retention_days", { from, to: days, reason, rescheduled });
    }
    return { retention_days: days };
  });
}

/** A template's own retention (null = the default) and legal hold. Shorter, or lifting a hold, needs a reason; audited. */
export async function setTemplateSettings(ctx: Ctx, code: string, body: { retentionDays?: unknown; legalHold?: unknown; reason?: unknown; has: { retention: boolean; hold: boolean } }) {
  requireAdmin(ctx.actor);
  if (!body.has.retention && !body.has.hold) throw refuse(400, "NOTHING_TO_CHANGE", "Give retention_days or legal_hold.");
  const days = body.has.retention ? checkDays(body.retentionDays, true) : undefined;
  if (body.has.hold && typeof body.legalHold !== "boolean") throw refuse(400, "BAD_HOLD", "legal_hold is true or false.");
  return inTransaction(ctx.db, async (client) => {
    const template = await findTemplate(client, code, true);
    const fallback = await retentionDays(client, null);
    const fromEffective = template.retention_days ?? fallback;
    const retentionChanges = days !== undefined && days !== template.retention_days;
    const holdChanges = body.has.hold && body.legalHold !== template.legal_hold;
    const shorter = retentionChanges && (days ?? fallback) < fromEffective;
    const lifting = holdChanges && body.legalHold === false;
    const reason = shorter || lifting ? checkReason(body.reason) : optionalReason(body.reason);
    if (retentionChanges) {
      await client.query(`UPDATE form_templates SET retention_days = $2 WHERE id = $1`, [template.id, days]);
      const rescheduled = await reschedule(client, template.id);
      await settingAudit(client, ctx.actor, "template.retention", "form_template", template.code, {
        from: template.retention_days ?? fromEffective,
        to: days ?? fallback,
        own_retention: days,
        reason,
        rescheduled,
      });
    }
    if (holdChanges) {
      await client.query(`UPDATE form_templates SET legal_hold = $2 WHERE id = $1`, [template.id, body.legalHold]);
      await settingAudit(client, ctx.actor, "template.legal_hold", "form_template", template.code, { from: template.legal_hold, to: body.legalHold, reason });
    }
    const now = await findTemplate(client, code);
    return { code: now.code, retention_days: now.retention_days, legal_hold: now.legal_hold };
  });
}
