import type { PoolClient } from "pg";
import { NOTIFICATION_COLUMN, type AccountRole } from "./accountRoles";
import { notificationKind } from "./notificationKinds";
import { notificationLink, safeLink } from "./notificationLinks";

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
  return insertNotificationRows(
    client,
    role,
    unique.map((id) => ({ id })),
    input
  );
}

/**
 * The same single INSERT, for notifications that each point somewhere of
 * their own (a group message's thread): every row may carry its own link and
 * record. The kind follows the link, so it is worked out per row in memory.
 */
export async function insertNotificationRows(
  client: PoolClient,
  role: AccountRole,
  rows: Array<{ id: string; link?: string | null; entity?: { type: string; id: string | number } }>,
  input: { title: string; message: string; type?: string }
): Promise<Array<{ recipient: { role: AccountRole; id: string }; notification: BatchNotificationRow }>> {
  const items = rows.filter((row) => String(row.id ?? "").trim() !== "");
  if (items.length === 0) return [];
  const column = NOTIFICATION_COLUMN[role];
  if (!column) throw new Error(`No notification column for role ${role}.`);

  const type = input.type || "info";
  const links: Array<string | null> = [];
  const entityTypes: Array<string | null> = [];
  const entityIds: Array<string | null> = [];
  const kinds: string[] = [];
  const actions: boolean[] = [];
  for (const row of items) {
    const entity = row.entity && String(row.entity.id) !== "" ? row.entity : undefined;
    const link = safeLink(row.link) ?? notificationLink(role, type, input.title, entity);
    const rule = notificationKind(role, type, input.title, link);
    links.push(link);
    entityTypes.push(entity ? String(entity.type).slice(0, 40) : null);
    entityIds.push(entity ? String(entity.id).slice(0, 80) : null);
    kinds.push(rule.kind);
    actions.push(rule.actionRequired);
  }

  // The column name comes from the fixed NOTIFICATION_COLUMN map, never from input.
  const result = await client.query<BatchNotificationRow & { recipient_id: string }>(
    `
    INSERT INTO notifications (${column}, title, message, type, is_read, link, entity_type, entity_id, kind, action_required)
    SELECT u.id, $2, $3, $4, FALSE, u.link, u.entity_type, u.entity_id, u.kind, u.action_required
    FROM UNNEST($1::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::boolean[])
         AS u(id, link, entity_type, entity_id, kind, action_required)
    RETURNING ${column} AS recipient_id, id, title, message, type, created_at, link,
              entity_type, entity_id, kind, action_required, acted_at
    `,
    [
      items.map((row) => String(row.id).trim()),
      input.title,
      input.message,
      type,
      links,
      entityTypes,
      entityIds,
      kinds,
      actions,
    ]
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
