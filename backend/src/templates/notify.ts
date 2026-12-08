import { logger } from "../services/logger";
import { phClock, phSql } from "../services/phTime";
import { facultyAudience, facultySees, sees, visibleCampuses } from "./audience";
import { audit, findVersion, inTransaction, manilaWhen, refuse, requireReviewer, type Ctx, type Db, type Tell, type Tx } from "./lifecycle";

export { facultyAudience };

/*
|--------------------------------------------------------------------------
| FACULTY ARE TOLD ABOUT NEW FORM VERSIONS AND ACKNOWLEDGE THEM
| (Plan A, Task 6; design A §8, §9)
|--------------------------------------------------------------------------
|
| A publish (approve now, the scheduled job, a rollback) writes down, in its own
| transaction, one 'published' row in template_notices per faculty member whose
| scope sees the template's campus (audience.ts; lifecycle.ts planNotices).
|
|   sendTemplateNotices   the job templates.notify (every 5 minutes, and straight
|                         after a publish): adds reminders on the 3rd and 7th
|                         Manila day after the publish for those who have not
|                         acknowledged and are still in scope, then sends every
|                         row not yet sent: in the app (push follows the person's
|                         settings), and by email when email is set up. A row is
|                         sent once: each is taken FOR UPDATE SKIP LOCKED, so two
|                         replicas never take the same one, and marked sent in
|                         the same transaction. One that no longer applies (a
|                         newer version is in force, they acknowledged, the
|                         account was deactivated) is cancelled, never sent late.
|   acknowledge           "I have read this": the faculty member, for themself,
|                         for the version in force of a template they see. Once
|                         per time in force: the first time stands; audited. A
|                         rollback puts a version in force again, so it is read
|                         again: an acknowledgement counts for a notice only when
|                         acknowledged_at >= the notice's published_at.
|   acknowledgements      who was told and who has not acknowledged (the IT
|                         Administrator and the Director).
|   myNotices             the versions a faculty member was told about and has
|                         not acknowledged (the banner, TemplateNotice.tsx).
|
| A crash between telling and marking sent can tell one person twice on the next
| run (the same as the task reminders); never zero times.
|
*/

/** The notification type: what the push target, the bell and the preferences see. */
export const NOTICE_TYPE = "template_published";

/** Sends one email; false when the person has none, or turned these emails off. Throws when sending fails. */
export type Emailer = (to: { id: string }, subject: string, text: string) => Promise<boolean>;

export type NoticeDeps = {
  tell: Tell;
  /** Absent (email not set up on this server): in the app only. */
  email?: Emailer | null;
  /** The time now (default the clock; tests name one). Reminders start only from REMIND_FROM Manila time. */
  now?: Date;
  /** The Manila date the reminders are worked out for (default the date of `now`; tests name a day). */
  today?: string;
  /** At most this many rows sent in one run (default 500); the rest wait for the next. */
  limit?: number;
};

export type NoticeRun = { planned: number; sent: number; emailed: number; cancelled: number; failed: number };

type Stage = "published" | "reminder_3" | "reminder_7";
const MAX_ATTEMPTS = 5;
/** Reminders are not started for a version in force longer than this (the job was down): told late is still told, but not weeks late. */
const REMINDER_WINDOW_DAYS = 14;
/** Reminders (push and email too) are not sent at night: from this Manila time on. */
const REMIND_FROM = "08:00";

/** SQL: `a` (template_acknowledgements) acknowledges notice `n` for that time in force. */
const ACKNOWLEDGES = `a.version_id = n.version_id AND a.account_kind = n.account_kind AND TRIM(a.account_id) = TRIM(n.account_id) AND a.acknowledged_at >= n.published_at`;

type Query = Pick<Tx, "query">;

/** Still told: an active account with a live coordinator or instructor grant whose scope sees the template. */
async function stillInScope(db: Query, id: string, campusId: number | null): Promise<boolean> {
  const roles = (
    await db.query<{ role: "coordinator" | "instructor" }>(
      `SELECT DISTINCT g.role FROM role_grants g JOIN coordinators c ON TRIM(c.coordinator_id) = TRIM(g.account_id)
       WHERE g.account_kind = 'faculty' AND TRIM(g.account_id) = TRIM($1) AND g.revoked_at IS NULL AND c.is_active
         AND g.role IN ('coordinator', 'instructor')`,
      [id]
    )
  ).rows;
  for (const { role } of roles) if (await facultySees(db, id, role, campusId)) return true;
  return false;
}

/**
 * Reminder rows for the versions in force: 'reminder_3' from the 3rd Manila day after the
 * publish, 'reminder_7' from the 7th (only that one, if both are due), to those told who
 * have not acknowledged and are still in scope. Returns how many were added.
 */
async function planReminders(db: Query, today: string): Promise<number> {
  const due = (
    await db.query<{ id: number; campus_id: number | null; age: number }>(
      `SELECT v.id, t.campus_id, ($1::date - ${phSql.date("v.published_at")}) AS age
       FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id
       WHERE v.status = 'published' AND v.published_at IS NOT NULL
         AND ($1::date - ${phSql.date("v.published_at")}) BETWEEN 3 AND $2::int`,
      [today, REMINDER_WINDOW_DAYS]
    )
  ).rows;
  let planned = 0;
  for (const version of due) {
    const stage: Stage = version.age >= 7 ? "reminder_7" : "reminder_3";
    const waiting = (
      await db.query<{ account_id: string }>(
        `SELECT n.account_id FROM template_notices n
         JOIN form_template_versions v ON v.id = n.version_id AND v.published_at = n.published_at
         WHERE n.version_id = $1 AND n.stage = 'published'
           AND NOT EXISTS (SELECT 1 FROM template_acknowledgements a WHERE ${ACKNOWLEDGES})
           AND NOT EXISTS (SELECT 1 FROM template_notices r
                            WHERE r.version_id = n.version_id AND r.published_at = n.published_at
                              AND r.account_kind = n.account_kind AND r.account_id = n.account_id AND r.stage = $2)`,
        [version.id, stage]
      )
    ).rows;
    const remind: string[] = [];
    for (const { account_id } of waiting) if (await stillInScope(db, account_id, version.campus_id)) remind.push(account_id);
    if (!remind.length) continue;
    const added = await db.query(
      `INSERT INTO template_notices (version_id, published_at, replaced_version_id, account_kind, account_id, stage)
       SELECT n.version_id, n.published_at, n.replaced_version_id, n.account_kind, n.account_id, $2
         FROM template_notices n JOIN form_template_versions v ON v.id = n.version_id AND v.published_at = n.published_at
        WHERE n.version_id = $1 AND n.stage = 'published' AND n.account_id = ANY($3::text[])
       ON CONFLICT DO NOTHING`,
      [version.id, stage, remind]
    );
    planned += added.rowCount ?? 0;
  }
  return planned;
}

type NoticeRow = {
  id: number;
  version_id: number;
  published_at: Date;
  replaced_version_id: number | null;
  account_kind: string;
  account_id: string;
  stage: Stage;
};

/**
 * Why a row not yet sent no longer applies, or null when it is still to be sent. The
 * times are compared in SQL: a JavaScript Date keeps milliseconds, Postgres microseconds.
 */
async function noLongerApplies(db: Query, notice: NoticeRow): Promise<string | null> {
  const state = (
    await db.query<{ in_force: boolean; active: boolean | null; acknowledged: boolean; later_reminder: boolean }>(
      `SELECT (v.status = 'published' AND v.published_at = n.published_at) AS in_force,
              (SELECT c.is_active FROM coordinators c WHERE TRIM(c.coordinator_id) = TRIM(n.account_id)) AS active,
              EXISTS (SELECT 1 FROM template_acknowledgements a WHERE ${ACKNOWLEDGES}) AS acknowledged,
              EXISTS (SELECT 1 FROM template_notices r
                       WHERE r.version_id = n.version_id AND r.published_at = n.published_at AND r.account_kind = n.account_kind
                         AND r.account_id = n.account_id AND r.stage = 'reminder_7') AS later_reminder
       FROM template_notices n JOIN form_template_versions v ON v.id = n.version_id
       WHERE n.id = $1`,
      [notice.id]
    )
  ).rows[0];
  if (!state || !state.in_force) return "not_in_force";
  if (!state.active) return "inactive";
  if (state.acknowledged) return "acknowledged";
  if (notice.stage === "reminder_3" && state.later_reminder) return "superseded";
  return null;
}

/** Ends with a full stop (or ? or !). */
const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "1 field added, 2 fields removed" against the version it replaced. */
function fieldCounts(now: { name: string }[] | null, before: { name: string }[] | null | undefined, first: boolean): string {
  if (first || !Array.isArray(before)) return "first version in the app";
  const was = new Set(before.map((f) => f.name));
  const is = new Set((now ?? []).map((f) => f.name));
  const added = [...is].filter((name) => !was.has(name)).length;
  const removed = [...was].filter((name) => !is.has(name)).length;
  if (!added && !removed) return "no fields added or removed";
  return [added ? `${plural(added, "field")} added` : null, removed ? `${plural(removed, "field")} removed` : null].filter(Boolean).join(", ");
}

/** The words of one notice: what changed, the field counts, the date it is in force, where to read it. */
async function noticeText(db: Query, notice: NoticeRow): Promise<{ title: string; message: string; link: string }> {
  const row = (
    await db.query<{ code: string; title: string; version: string; psu_revision: string | null; change_summary: string; field_schema: { name: string }[] | null }>(
      `SELECT t.code, t.title, v.version, v.psu_revision, v.change_summary, v.field_schema
       FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id WHERE v.id = $1`,
      [notice.version_id]
    )
  ).rows[0];
  const before = notice.replaced_version_id
    ? (await db.query<{ field_schema: { name: string }[] | null }>(`SELECT field_schema FROM form_template_versions WHERE id = $1`, [notice.replaced_version_id])).rows[0]
        ?.field_schema
    : null;
  const coordinator = (
    await db.query(
      `SELECT 1 FROM role_grants WHERE account_kind = 'faculty' AND TRIM(account_id) = TRIM($1) AND role = 'coordinator' AND revoked_at IS NULL LIMIT 1`,
      [notice.account_id]
    )
  ).rowCount;
  const name = `${row.code} v${row.version}`;
  const title =
    notice.stage === "published" ? `New form version: ${name}` : notice.stage === "reminder_3" ? `Reminder: please read ${name}` : `Last reminder: please read ${name}`;
  const message =
    `${name} (${row.title}${row.psu_revision ? `, ${row.psu_revision}` : ""}) is the form in use from ${manilaWhen(new Date(notice.published_at))} (Manila time). ` +
    `What changed: ${sentence(row.change_summary)} Fields: ${fieldCounts(row.field_schema, before, notice.replaced_version_id === null)}. ` +
    `Open INTERNet and choose "I have read this".`;
  return { title, message, link: coordinator ? "/coordinator/form-notices" : "/instructor/home" };
}

/** The job templates.notify. */
export async function sendTemplateNotices(db: Db, deps: NoticeDeps): Promise<NoticeRun> {
  const run: NoticeRun = { planned: 0, sent: 0, emailed: 0, cancelled: 0, failed: 0 };
  const clock = phClock(deps.now ?? new Date());
  if (clock.time >= REMIND_FROM) run.planned = await planReminders(db, deps.today ?? clock.date);
  const failedNow: number[] = [];
  const limit = deps.limit ?? 500;
  for (let taken = 0; taken < limit; taken += 1) {
    const client = await db.connect();
    let notice: NoticeRow | undefined;
    try {
      await client.query("BEGIN");
      notice = (
        await client.query<NoticeRow>(
          `SELECT id, version_id, published_at, replaced_version_id, account_kind, account_id, stage
           FROM template_notices
           WHERE notified_at IS NULL AND cancelled_at IS NULL AND attempts < $1 AND NOT (id = ANY($2::int[]))
           ORDER BY id LIMIT 1
           FOR UPDATE SKIP LOCKED`,
          [MAX_ATTEMPTS, failedNow]
        )
      ).rows[0];
      if (!notice) {
        await client.query("COMMIT");
        break;
      }
      const why = await noLongerApplies(client, notice);
      if (why) {
        await client.query(`UPDATE template_notices SET cancelled_at = NOW(), cancel_reason = $2 WHERE id = $1`, [notice.id, why]);
        await client.query("COMMIT");
        run.cancelled += 1;
        continue;
      }
      const text = await noticeText(client, notice);
      await deps.tell(
        { role: "coordinator", id: notice.account_id },
        { ...text, type: NOTICE_TYPE, entity: { type: "form_template_version", id: notice.version_id } }
      );
      let emailed = false;
      if (deps.email) {
        // Best effort, once: the notice is in the app whatever happens to the email.
        emailed = await deps
          .email({ id: notice.account_id }, text.title, `${text.message}\n\nSign in to INTERNet to read it.`)
          .catch((err) => {
            logger.warn({ err, noticeId: notice?.id }, "a form template notice email could not be sent");
            return false;
          });
      }
      await client.query(`UPDATE template_notices SET notified_at = NOW(), emailed_at = CASE WHEN $2::boolean THEN NOW() END WHERE id = $1`, [notice.id, emailed]);
      await client.query("COMMIT");
      run.sent += 1;
      if (emailed) run.emailed += 1;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      run.failed += 1;
      if (notice) {
        failedNow.push(notice.id);
        // Tried again on the next run, up to MAX_ATTEMPTS, behind the others.
        await db.query(`UPDATE template_notices SET attempts = attempts + 1 WHERE id = $1`, [notice.id]).catch(() => undefined);
      }
      logger.error({ err: error, noticeId: notice?.id }, "a form template notice could not be sent");
      if (!notice) break;
    } finally {
      client.release();
    }
  }
  return run;
}

// ---------------------------------------------------------------- acknowledgements

function requireFaculty(ctx: Ctx): void {
  if (ctx.actor.role !== "coordinator") throw refuse(403, "FORBIDDEN", "Coordinators and instructors acknowledge new form versions.");
}

/**
 * "I have read this", for the version in force of a template the faculty member sees.
 * Once per time in force (the first time stands); after a rollback, once more.
 */
export async function acknowledge(ctx: Ctx, code: string, version: string): Promise<{ acknowledged_at: string; already: boolean }> {
  requireFaculty(ctx);
  const db = ctx.db as unknown as Tx;
  const row = await findVersion(db, code, version);
  if (!sees(await visibleCampuses(db, ctx.actor, ctx.scope), row.campus_id)) throw refuse(404, "NOT_FOUND", "That version was not found.");
  if (row.status !== "published") {
    throw refuse(409, "NOT_IN_FORCE", `${code} v${row.version} is not the version in use, so there is nothing to acknowledge.`);
  }
  return inTransaction(ctx.db, async (client) => {
    // The time in force is read from the row itself (a JavaScript Date would drop its microseconds).
    const made = (
      await client.query<{ acknowledged_at: Date }>(
        `INSERT INTO template_acknowledgements (version_id, published_at, account_kind, account_id)
         SELECT v.id, v.published_at, 'faculty', $2 FROM form_template_versions v
          WHERE v.id = $1 AND v.status = 'published' AND v.published_at IS NOT NULL
         ON CONFLICT (version_id, published_at, account_kind, account_id) DO NOTHING RETURNING acknowledged_at`,
        [row.id, ctx.actor.id]
      )
    ).rows[0];
    if (!made) {
      const first = (
        await client.query<{ acknowledged_at: Date }>(
          `SELECT a.acknowledged_at FROM template_acknowledgements a
             JOIN form_template_versions v ON v.id = a.version_id AND v.status = 'published' AND v.published_at = a.published_at
           WHERE a.version_id = $1 AND a.account_kind = 'faculty' AND a.account_id = $2`,
          [row.id, ctx.actor.id]
        )
      ).rows[0];
      // A newer version went into force since the check above.
      if (!first) throw refuse(409, "NOT_IN_FORCE", `${code} v${row.version} is not the version in use, so there is nothing to acknowledge.`);
      return { acknowledged_at: new Date(first.acknowledged_at).toISOString(), already: true };
    }
    // What was still to be sent to them about this version no longer is.
    await client.query(
      `UPDATE template_notices SET cancelled_at = NOW(), cancel_reason = 'acknowledged'
       WHERE version_id = $1 AND account_kind = 'faculty' AND TRIM(account_id) = TRIM($2) AND notified_at IS NULL AND cancelled_at IS NULL`,
      [row.id, ctx.actor.id]
    );
    await audit(client, ctx.actor, "template.acknowledge", row.id, { code, version: row.version, acting_as: ctx.actor.acting ?? ctx.actor.role });
    return { acknowledged_at: new Date(made.acknowledged_at).toISOString(), already: false };
  });
}

type Person = { account_id: string; name: string | null; active: boolean | null; told_at: string | null; reminders: number; acknowledged_at: string | null; was_told: boolean };

/** Who was told about a version and who has acknowledged it (the IT Administrator and the Director). */
export async function acknowledgements(ctx: Ctx, code: string, version: string) {
  requireReviewer(ctx.actor);
  const db = ctx.db as unknown as Tx;
  const row = await findVersion(db, code, version);
  const people = (
    await db.query<Person>(
      `WITH told AS (
         -- Told for the time in force now, the rule ACKNOWLEDGES counts by: someone told only
         -- before a rollback, and out of scope at the rollback, is not waiting for anything.
         SELECT TRIM(n.account_id) AS account_id, MIN(n.notified_at) FILTER (WHERE n.stage = 'published') AS told_at,
                COUNT(*) FILTER (WHERE n.stage <> 'published' AND n.notified_at IS NOT NULL)::int AS reminders,
                BOOL_OR(n.stage = 'published') AS was_told
         FROM template_notices n JOIN form_template_versions v ON v.id = n.version_id AND n.published_at = v.published_at
         WHERE n.version_id = $1 AND n.account_kind = 'faculty' GROUP BY TRIM(n.account_id)
       ), acks AS (
         -- Read since the version last went into force (a rollback is read again).
         SELECT TRIM(a.account_id) AS account_id, MAX(a.acknowledged_at) AS acknowledged_at
         FROM template_acknowledgements a JOIN form_template_versions v ON v.id = a.version_id
         WHERE a.version_id = $1 AND a.account_kind = 'faculty' AND (v.published_at IS NULL OR a.acknowledged_at >= v.published_at)
         GROUP BY TRIM(a.account_id)
       )
       SELECT COALESCE(t.account_id, a.account_id) AS account_id, c.name, c.is_active AS active,
              t.told_at, COALESCE(t.reminders, 0) AS reminders, a.acknowledged_at, COALESCE(t.was_told, FALSE) AS was_told
       FROM told t FULL JOIN acks a ON a.account_id = t.account_id
       LEFT JOIN coordinators c ON TRIM(c.coordinator_id) = COALESCE(t.account_id, a.account_id)
       ORDER BY c.name NULLS LAST, 1`,
      [row.id]
    )
  ).rows;
  const told = (
    await db.query<{ n: number }>(
      `SELECT COUNT(DISTINCT TRIM(n.account_id))::int AS n
       FROM template_notices n JOIN form_template_versions v ON v.id = n.version_id AND n.published_at = v.published_at
       WHERE n.version_id = $1 AND n.account_kind = 'faculty' AND n.stage = 'published'`,
      [row.id]
    )
  ).rows[0].n;
  const done = people.filter((p) => p.acknowledged_at !== null);
  const shown = ({ was_told: _wasTold, ...person }: Person) => person;
  return {
    code,
    version: row.version,
    status: row.status,
    published_at: row.published_at,
    /** How many faculty were (to be) told for the time this version is (last was) in force. */
    told,
    /** Of those told (T9 N4): someone who gained scope after the publish may read it too (listed in done), but is not counted. */
    acknowledged: done.filter((p) => p.was_told).length,
    waiting: people.filter((p) => p.acknowledged_at === null).map(shown),
    done: done.map(shown),
  };
}

/** The versions in force a faculty member was told about, sees, and has not acknowledged, newest first. */
export async function myNotices(ctx: Ctx) {
  requireFaculty(ctx);
  const db = ctx.db as unknown as Tx;
  const rows = (
    await db.query<{ code: string; title: string; campus_id: number | null; version: string; psu_revision: string | null; change_summary: string; published_at: string }>(
      `SELECT DISTINCT ON (v.id) t.code, t.title, t.campus_id, v.version, v.psu_revision, v.change_summary, v.published_at
       FROM template_notices n
       JOIN form_template_versions v ON v.id = n.version_id AND v.status = 'published' AND v.published_at = n.published_at
       JOIN form_templates t ON t.id = v.template_id
       WHERE n.account_kind = 'faculty' AND TRIM(n.account_id) = TRIM($1) AND n.stage = 'published'
         AND NOT EXISTS (SELECT 1 FROM template_acknowledgements a WHERE ${ACKNOWLEDGES})
       ORDER BY v.id`,
      [ctx.actor.id]
    )
  ).rows;
  const campuses = await visibleCampuses(db, ctx.actor, ctx.scope);
  return rows
    .filter((r) => sees(campuses, r.campus_id))
    .sort((a, b) => new Date(b.published_at).getTime() - new Date(a.published_at).getTime())
    .slice(0, 20)
    .map(({ campus_id: _campus, ...notice }) => notice);
}
