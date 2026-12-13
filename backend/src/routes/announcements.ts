import crypto from "crypto";
import type { Express, Request, RequestHandler } from "express";
import type { Pool } from "pg";
import { currentScope } from "../auth/scope";
import { getRegistry } from "../filters/registries";
import { BadFilter, parseFilter } from "../filters/parse";
import { buildQuery, describeSpec } from "../filters/build";
import type { FilterSpec } from "../filters/registry";
import { tryEnqueue } from "../jobs/queue";
import type { AccountRole } from "../services/accountRoles";
import {
  forEachLimited,
  insertNotificationsForRole,
  type BatchNotificationRow,
} from "../services/notificationBatch";

/** Sends a written notification to the person's devices, if they want it. */
export type PushFn = (
  recipient: { role: AccountRole; id: string },
  notification: BatchNotificationRow
) => Promise<unknown> | void;

/*
|--------------------------------------------------------------------------
| ANNOUNCEMENT AUDIENCE BUILDER (Plan C Task 7, C5)
|--------------------------------------------------------------------------
|
| Built on the unified filter engine (`trainees` and `supervisors`
| registries). Every preview and send is strictly scoped via currentScope().
| Recipients are frozen at send into `announcement_recipients`, fixing F-02
| drift where later joiners saw old announcements.
|
*/

type AuthedRequest = Request & {
  auth?: { id: string; role: string; email?: string };
};

export type AnnouncementPreset = {
  id: string;
  label: string;
  registry: "trainees" | "supervisors";
  spec: FilterSpec;
};

export const ANNOUNCEMENT_PRESETS: readonly AnnouncementPreset[] = Object.freeze([
  {
    id: "deployed",
    label: "All currently on OJT",
    registry: "trainees",
    spec: { all: [{ dim: "deployment_status", op: "in", values: ["deployed", "active"] }], any: [], not: [] },
  },
  {
    id: "needs_support",
    label: "Needs support",
    registry: "trainees",
    spec: { all: [{ dim: "needs_support", op: "eq", values: [true] }], any: [], not: [] },
  },
  {
    id: "not_deployed",
    label: "Not yet deployed / seeking",
    registry: "trainees",
    spec: { all: [{ dim: "deployment_status", op: "in", values: ["unassigned", "pending", "seeking"] }], any: [], not: [] },
  },
  {
    id: "near_completion",
    label: "Near completion (75–99%)",
    registry: "trainees",
    spec: { all: [{ dim: "hours_band", op: "in", values: ["75-99"] }], any: [], not: [] },
  },
  {
    id: "completed",
    label: "Completed OJT (100%)",
    registry: "trainees",
    spec: { all: [{ dim: "hours_band", op: "in", values: ["100"] }], any: [], not: [] },
  },
  {
    id: "dropped_or_leave",
    label: "Dropped / terminated / on leave",
    registry: "trainees",
    spec: { all: [{ dim: "deployment_status", op: "in", values: ["dropped", "terminated", "on_leave"] }], any: [], not: [] },
  },
  {
    id: "pending_requirements",
    label: "Pending requirements",
    registry: "trainees",
    spec: { all: [{ dim: "docs_missing", op: "between", from: 1 }], any: [], not: [] },
  },
  {
    id: "supervisors_owing_eval",
    label: "Supervisors owing evaluations",
    registry: "supervisors",
    spec: { all: [{ dim: "owes_evaluation", op: "eq", values: [true] }], any: [], not: [] },
  },
  {
    id: "supervisors_incomplete_profile",
    label: "Supervisors with incomplete profiles",
    registry: "supervisors",
    spec: { all: [{ dim: "profile_incomplete", op: "eq", values: [true] }], any: [], not: [] },
  },
]);

type PreviewPayload = {
  actorId: string;
  actorRole: string;
  registry: "trainees" | "supervisors";
  spec: FilterSpec;
  total: number;
  exp: number;
};

const PREVIEW_TTL_MS = 15 * 60 * 1000;

function previewSecret(): string {
  return process.env.JWT_SECRET || process.env.SESSION_SECRET || "internet-announcement-preview-secret";
}

function signPreviewToken(payload: PreviewPayload): string {
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", previewSecret()).update(data).digest("base64url");
  return `${data}.${sig}`;
}

function verifyPreviewToken(token: string): PreviewPayload | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expected = crypto.createHmac("sha256", previewSecret()).update(data).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as PreviewPayload;
    if (!parsed || typeof parsed.exp !== "number" || parsed.exp < Date.now()) return null;
    if (parsed.registry !== "trainees" && parsed.registry !== "supervisors") return null;
    return parsed;
  } catch {
    return null;
  }
}

async function resolveRecipients(
  pool: Pool,
  registryName: "trainees" | "supervisors",
  spec: FilterSpec
): Promise<Array<{ id: string; name: string }>> {
  const registry = getRegistry(registryName);
  if (!registry) throw new BadFilter("Unsupported announcement registry.");
  const scope = currentScope();
  const built = buildQuery(registry, spec, scope, { unpaged: true });
  const result = await pool.query<Record<string, unknown>>(built.sql, built.values);
  const idKey = registryName === "trainees" ? "student_id" : "supervisor_id";
  const seen = new Set<string>();
  const out: Array<{ id: string; name: string }> = [];
  for (const row of result.rows) {
    const id = String(row[idKey] ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: String(row.name ?? id) });
  }
  return out;
}

/**
 * Delivers an announcement to its frozen recipients once.
 *
 * G-2: the sent_at claim, the notification rows (one INSERT per role, not
 * one per person) and the live-stream messages are one transaction, so a
 * retried job never sends twice and a failure leaves nothing half sent.
 * Pushes to devices go out after COMMIT, a few at a time, without holding
 * up the sender.
 */
export async function deliverFrozenAnnouncement(
  pool: Pool,
  pushNotification: PushFn | undefined,
  announcementId: number
): Promise<{ delivered: number }> {
  const client = await pool.connect();
  let written: Awaited<ReturnType<typeof insertNotificationsForRole>> = [];
  try {
    await client.query("BEGIN");
    const annRes = await client.query<{
      id: number;
      title: string;
      message: string;
      channels: string[] | null;
    }>(
      `UPDATE announcements SET sent_at = NOW()
       WHERE id = $1 AND sent_at IS NULL
       RETURNING id, title, message, channels`,
      [announcementId]
    );
    const ann = annRes.rows[0];
    if (!ann) {
      await client.query("ROLLBACK");
      return { delivered: 0 };
    }

    const channels = Array.isArray(ann.channels) && ann.channels.length > 0 ? ann.channels : ["inapp"];
    if (channels.includes("inapp")) {
      const recRes = await client.query<{ recipient_kind: string; recipient_id: string }>(
        `SELECT recipient_kind, recipient_id FROM announcement_recipients WHERE announcement_id = $1`,
        [announcementId]
      );
      const input = { title: `Announcement: ${ann.title}`, message: ann.message, type: "announcement" };
      const idsOf = (kind: string) =>
        recRes.rows.filter((r) => r.recipient_kind === kind).map((r) => r.recipient_id);
      written = [
        ...(await insertNotificationsForRole(client, "student", idsOf("student"), input)),
        ...(await insertNotificationsForRole(client, "supervisor", idsOf("supervisor"), input)),
      ];
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  if (pushNotification && written.length > 0) {
    void forEachLimited(written, 4, async (entry) => pushNotification(entry.recipient, entry.notification));
  }
  return { delivered: written.length };
}

export function registerAnnouncementRoutes(
  app: Express,
  {
    pool,
    requireStaff,
    pushNotification,
  }: { pool: Pool; requireStaff: RequestHandler; pushNotification?: PushFn }
) {
  app.get("/api/announcements/presets", requireStaff, (_req, res) => {
    return res.json({ presets: ANNOUNCEMENT_PRESETS });
  });

  app.post("/api/announcements/preview", requireStaff, async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      const registryName = req.body?.registry === "supervisors" ? "supervisors" : "trainees";
      const registry = getRegistry(registryName)!;
      const rawSpec = req.body?.spec;
      const spec = parseFilter(
        registry,
        typeof rawSpec === "string"
          ? rawSpec
          : rawSpec && typeof rawSpec === "object"
            ? Buffer.from(JSON.stringify(rawSpec), "utf8").toString("base64url")
            : undefined
      );

      const recipients = await resolveRecipients(pool, registryName, spec);
      const previewToken = signPreviewToken({
        actorId: auth.id,
        actorRole: auth.role,
        registry: registryName,
        spec,
        total: recipients.length,
        exp: Date.now() + PREVIEW_TTL_MS,
      });

      return res.json({
        registry: registryName,
        total: recipients.length,
        sample: recipients.slice(0, 50),
        previewToken,
        description: describeSpec(registry, spec),
        requiresConfirmCount: recipients.length > 50,
      });
    } catch (error) {
      if (error instanceof BadFilter) {
        return res.status(400).json({ error: error.message });
      }
      console.error("ANNOUNCEMENT PREVIEW ERROR:", error);
      return res.status(500).json({ error: "Failed to preview announcement audience." });
    }
  });

  app.post("/api/announcements", requireStaff, async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      const previewToken = String(req.body?.previewToken ?? "");
      const title = String(req.body?.title ?? "").trim();
      const body = String(req.body?.body ?? req.body?.message ?? "").trim();
      const scheduledForRaw = req.body?.scheduledFor ? String(req.body.scheduledFor).trim() : null;
      const confirmCount = req.body?.confirmCount;

      if (title.length < 3 || title.length > 120) {
        return res.status(400).json({ error: "Give the announcement a title (3 to 120 characters)." });
      }
      if (body.length < 5 || body.length > 2000) {
        return res.status(400).json({ error: "Write the announcement (5 to 2000 characters)." });
      }

      const preview = verifyPreviewToken(previewToken);
      if (!preview) {
        return res.status(400).json({ error: "Preview has expired or is invalid. Preview the audience again." });
      }
      if (preview.actorId !== auth.id || preview.actorRole !== auth.role) {
        return res.status(403).json({ error: "Preview token belongs to another account." });
      }

      // Re-resolve in the caller's live scope and freeze recipients now
      const recipients = await resolveRecipients(pool, preview.registry, preview.spec);
      if (recipients.length === 0) {
        return res.status(409).json({ error: "There is nobody active in that audience to send to." });
      }

      if (preview.total > 50) {
        const confirmed = Number(confirmCount);
        if (!Number.isFinite(confirmed) || confirmed !== preview.total) {
          return res.status(409).json({
            error: `Type ${preview.total} to confirm sending to more than 50 recipients.`,
            expectedCount: preview.total,
          });
        }
      }

      const allowedChannels = new Set(["inapp", "push", "email"]);
      const rawChannels = Array.isArray(req.body?.channels) ? req.body.channels : ["inapp"];
      const channels = [...new Set(rawChannels.map(String).filter((c) => allowedChannels.has(c)))];
      if (channels.length === 0) channels.push("inapp");

      let scheduledFor: Date | null = null;
      if (scheduledForRaw) {
        const d = new Date(scheduledForRaw);
        if (Number.isNaN(d.getTime())) {
          return res.status(400).json({ error: "Invalid schedule date/time." });
        }
        scheduledFor = d;
      }

      const legacyAudience = preview.registry === "supervisors" ? "supervisors" : "students";
      const recipientKind = preview.registry === "supervisors" ? "supervisor" : "student";

      const saved = await pool.query<{
        id: number;
        title: string;
        message: string;
        audience: string;
        registry: string;
        recipients: number;
        channels: string[];
        scheduled_for: string | null;
        created_at: string;
      }>(
        `INSERT INTO announcements (title, message, audience, created_by, recipients, spec, registry, scheduled_for, channels, recipients_frozen)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::text[], TRUE)
         RETURNING id, title, message, audience, registry, recipients, channels, scheduled_for, created_at`,
        [
          title,
          body,
          legacyAudience,
          auth.id,
          recipients.length,
          JSON.stringify(preview.spec),
          preview.registry,
          scheduledFor ? scheduledFor.toISOString() : null,
          channels,
        ]
      );
      const announcement = saved.rows[0];

      // Freeze exact recipient list into announcement_recipients
      const ids = recipients.map((r) => r.id);
      const names = recipients.map((r) => r.name);
      await pool.query(
        `INSERT INTO announcement_recipients (announcement_id, recipient_kind, recipient_id, recipient_name)
         SELECT $1, $2, u.id, u.name
         FROM UNNEST($3::text[], $4::text[]) AS u(id, name)
         ON CONFLICT (announcement_id, recipient_kind, recipient_id) DO NOTHING`,
        [announcement.id, recipientKind, ids, names]
      );

      // Deliver now or schedule via pg-boss
      const isFuture = scheduledFor && scheduledFor.getTime() > Date.now() + 5000;
      if (isFuture) {
        await tryEnqueue("announcement.send", { announcementId: announcement.id }, { startAfter: scheduledFor });
      } else {
        await deliverFrozenAnnouncement(pool, pushNotification, announcement.id);
      }

      await pool
        .query(
          `INSERT INTO audit_log (actor_role, actor_id, action, target_type, target_id, details)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
          [
            auth.role,
            auth.id,
            "announcement.send",
            "announcement",
            String(announcement.id),
            JSON.stringify({
              registry: preview.registry,
              recipients: recipients.length,
              channels,
              scheduledFor: scheduledFor ? scheduledFor.toISOString() : null,
            }),
          ]
        )
        .catch(() => undefined);

      return res.status(201).json({
        message: isFuture
          ? `Announcement scheduled for ${recipients.length} ${recipients.length === 1 ? "person" : "people"}.`
          : `Announcement sent to ${recipients.length} ${recipients.length === 1 ? "person" : "people"}.`,
        announcement,
        recipients: recipients.length,
      });
    } catch (error) {
      console.error("CREATE ANNOUNCEMENT ERROR:", error);
      return res.status(500).json({ error: "Failed to send the announcement." });
    }
  });

  app.get("/api/announcements/:id/unread", requireStaff, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(404).json({ error: "Announcement not found." });
      }
      const exists = await pool.query<{ id: number; recipients: number; recipients_frozen: boolean }>(
        `SELECT id, recipients, recipients_frozen FROM announcements WHERE id = $1`,
        [id]
      );
      if (exists.rows.length === 0) {
        return res.status(404).json({ error: "Announcement not found." });
      }

      const rows = await pool.query<{
        recipient_kind: string;
        recipient_id: string;
        recipient_name: string | null;
        is_read: boolean;
      }>(
        `SELECT ar.recipient_kind, ar.recipient_id, ar.recipient_name,
                EXISTS (
                  SELECT 1 FROM announcement_reads r
                  WHERE r.announcement_id = ar.announcement_id
                    AND r.role = ar.recipient_kind
                    AND r.account_id = ar.recipient_id
                ) AS is_read
         FROM announcement_recipients ar
         WHERE ar.announcement_id = $1
         ORDER BY ar.recipient_name ASC NULLS LAST, ar.recipient_id ASC`,
        [id]
      );

      const total = rows.rows.length;
      const readCount = rows.rows.filter((r) => r.is_read).length;
      const unread = rows.rows
        .filter((r) => !r.is_read)
        .map((r) => ({ kind: r.recipient_kind, id: r.recipient_id, name: r.recipient_name || r.recipient_id }));

      return res.json({
        announcementId: id,
        total,
        readCount,
        unreadCount: unread.length,
        unread,
      });
    } catch (error) {
      console.error("ANNOUNCEMENT UNREAD ERROR:", error);
      return res.status(500).json({ error: "Failed to load unread recipients." });
    }
  });
}
