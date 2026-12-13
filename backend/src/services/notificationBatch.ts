import type { PoolClient } from "pg";
import { NOTIFICATION_COLUMN, type AccountRole } from "./accountRoles";
import { notificationKind } from "./notificationKinds";
import { notificationLink } from "./notificationLinks";

/*
| G-2: one notification for many people of one role, written in a single
| INSERT ... SELECT FROM UNNEST instead of one INSERT per person. The link
| and kind depend only on the role, type and title, so they are worked out
| once. The live-stream message for every row goes out in one more query.
| Both run on the caller's client, so inside the caller's transaction the
| rows and the messages land together on COMMIT (Postgres holds NOTIFY
| until then).
*/

export type BatchNotificationRow = {
  id: number;
  title: string;
  message: string;
  type: string;
  created_at: string;
  link: string | null;
  entity_type: string | null;
  entity_id: string | null;
  kind: string;
  action_required: boolean;
  acted_at: string | null;
};

export async function insertNotificationsForRole(
  client: PoolClient,
  role: AccountRole,
  ids: string[],
  input: { title: string; message: string; type?: string }
): Promise<Array<{ recipient: { role: AccountRole; id: string }; notification: BatchNotificationRow }>> {
  const unique = [...new Set(ids.map((id) => String(id ?? "").trim()).filter(Boolean))];
  if (unique.length === 0) return [];
  const column = NOTIFICATION_COLUMN[role];
  if (!column) throw new Error(`No notification column for role ${role}.`);

  const type = input.type || "info";
  const link = notificationLink(role, type, input.title, undefined);
  const rule = notificationKind(role, type, input.title, link);

  // The column name comes from the fixed NOTIFICATION_COLUMN map, never from input.
  const result = await client.query<BatchNotificationRow & { recipient_id: string }>(
    `
    INSERT INTO notifications (${column}, title, message, type, is_read, link, kind, action_required)
    SELECT u.id, $2, $3, $4, FALSE, $5, $6, $7
    FROM UNNEST($1::text[]) AS u(id)
    RETURNING ${column} AS recipient_id, id, title, message, type, created_at, link,
              entity_type, entity_id, kind, action_required, acted_at
    `,
    [unique, input.title, input.message, type, link, rule.kind, rule.actionRequired]
  );

  const out = result.rows.map(({ recipient_id, ...notification }) => ({
    recipient: { role, id: String(recipient_id) },
    notification,
  }));
  if (out.length > 0) {
    await client.query(
      `SELECT pg_notify('internet_notifications', m) FROM UNNEST($1::text[]) AS m`,
      [out.map((entry) => JSON.stringify(entry))]
    );
  }
  return out;
}

/**
 * Runs `task` over `items` a few at a time, so a fan-out to thousands of
 * people does not take every database connection at once.
 */
export async function forEachLimited<T>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<unknown>
): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await task(item).catch(() => undefined);
    }
  });
  await Promise.all(workers);
}
