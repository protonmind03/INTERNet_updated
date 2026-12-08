import type { Pool, PoolClient } from "pg";

/*
|--------------------------------------------------------------------------
| THE OJT PROGRAMME'S RULES (migration 079)
|--------------------------------------------------------------------------
|
| One row a key in ojt_settings, like attendance_rules. Each rule is listed
| here with its default and how a sent value is read, so a key that is not
| listed can never be stored. A change returns the old and the new value
| for the audit log.
|
*/

type Db = Pick<Pool | PoolClient, "query">;

type Setting<T> = {
  label: string;
  fallback: T;
  /** A sent value, or null when it is not acceptable. */
  read: (value: unknown) => T | null;
  /** The stored text back to a value. */
  parse: (text: string) => T;
};

const flag = (label: string, fallback: boolean): Setting<boolean> => ({
  label,
  fallback,
  read: (value) => (typeof value === "boolean" ? value : null),
  parse: (text) => text === "true",
});

/** A whole number from min to max. */
const whole = (label: string, fallback: number, min: number, max: number): Setting<number> => ({
  label,
  fallback,
  read: (value) => (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null),
  parse: (text) => {
    const value = Number(text);
    return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
  },
});

/** One of a fixed list of words. */
const choice = <T extends string>(label: string, fallback: T, values: readonly T[]): Setting<T> => ({
  label,
  fallback,
  read: (value) => (typeof value === "string" && (values as readonly string[]).includes(value) ? (value as T) : null),
  parse: (text) => ((values as readonly string[]).includes(text) ? (text as T) : fallback),
});

/** A short string matching an optional regex. */
const shortText = (label: string, fallback: string, maxLen: number, pattern?: RegExp): Setting<string> => ({
  label,
  fallback,
  read: (value) => {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (trimmed.length > maxLen) return null;
    if (pattern && !pattern.test(trimmed)) return null;
    return trimmed;
  },
  parse: (text) => text.slice(0, maxLen),
});

export const OJT_SETTINGS = {
  // Phase 1.2: time-in only once cleared for deployment. Off until the OJT office turns it on.
  deployment_gate_enabled: flag("Deployment gate", false),
  // Phase 1.5: the HTE's share of the final grade, in percent; the instructor has the rest.
  grade_split_hte: whole("HTE share of the final grade", 50, 1, 99),
  // Phase 1.4: how many overtime requests a supervisor may approve for one trainee in an ISO week.
  overtime_max_per_week: whole("Overtime days a week", 2, 0, 7),
  // Phase 2.1: the geofence at time-in (services/geofence.ts). Off until the office turns it on.
  geofence_mode: choice("Location check at time-in", "off", ["off", "record", "review_outside"] as const),
  // Plan A (form templates): days an archived template version is kept before the purge job deletes it.
  template_retention_days: whole("Days an old form template is kept", 30, 7, 365),
  // Plan A: who approves a new form template version (D-03).
  template_approver: choice("Form template approver", "director", ["director"] as const),
  // Plan D Task 10: Settings center additions.
  academic_term: choice("Academic term", "1st Semester", ["1st Semester", "2nd Semester", "Midyear"] as const),
  academic_year: shortText("Academic year", "2025-2026", 9, /^\d{4}-\d{4}$/),
  photo_retention_days: whole("Time-in photo retention (days)", 90, 7, 365),
  at_risk_absence_days: whole("At-risk consecutive absence days", 5, 1, 30),
  notify_per_minute: whole("Notification send rate per minute", 60, 1, 600),
  notification_footer: shortText("Notification footer text", "", 200),
  // Plan C Task 1: "Needs support" thresholds for trainee_facts.
  support_pace_pct: whole("Needs support: pace delta percent", -15, -100, 0),
  support_dtr_streak: whole("Needs support: missed DTR days", 3, 1, 30),
  support_journal_weeks: whole("Needs support: weeks without journal", 2, 1, 12),
  support_inactive_days: whole("Needs support: inactive days", 7, 1, 60),
  support_eval_score: whole("Needs support: evaluation score threshold", 75, 0, 100),
} satisfies Record<string, Setting<unknown>>;

export type OjtSettingKey = keyof typeof OJT_SETTINGS;

/**
 * Rules the OJT rules route (PUT /api/coordinator/ojt-settings/:key) may not
 * change: the form template settings belong to the IT Admin's template
 * settings screen (Plan A, Task 5), where shortening the retention needs a
 * reason and is audited.
 */
export const TEMPLATE_SETTING_KEYS: ReadonlySet<OjtSettingKey> = new Set<OjtSettingKey>(["template_retention_days", "template_approver"]);
type ValueOf<K extends OjtSettingKey> = (typeof OJT_SETTINGS)[K]["fallback"];

export const isOjtSettingKey = (key: string): key is OjtSettingKey => Object.prototype.hasOwnProperty.call(OJT_SETTINGS, key);

/** Every rule with its value, for the pages that show them. */
export async function readOjtSettings(db: Db): Promise<Record<OjtSettingKey, unknown>> {
  const rows = (await db.query<{ key: string; value: string }>(`SELECT key, value FROM ojt_settings`)).rows;
  const stored = new Map(rows.map((row) => [row.key, row.value]));
  const out = {} as Record<OjtSettingKey, unknown>;
  for (const key of Object.keys(OJT_SETTINGS) as OjtSettingKey[]) {
    const setting = OJT_SETTINGS[key] as Setting<unknown>;
    const text = stored.get(key);
    out[key] = text === undefined ? setting.fallback : setting.parse(text);
  }
  return out;
}

export async function ojtSetting<K extends OjtSettingKey>(db: Db, key: K): Promise<ValueOf<K>> {
  const setting = OJT_SETTINGS[key] as Setting<ValueOf<K>>;
  const row = (await db.query<{ value: string }>(`SELECT value FROM ojt_settings WHERE key = $1`, [key])).rows[0];
  return row ? setting.parse(row.value) : setting.fallback;
}

/** Stores a rule. Returns the old and new value, or the problem with the value sent. */
export async function changeOjtSetting(
  db: Db,
  key: OjtSettingKey,
  value: unknown,
  actorId: string
): Promise<{ problem: string } | { old: unknown; value: unknown; label: string }> {
  const setting = OJT_SETTINGS[key] as Setting<unknown>;
  const read = setting.read(value);
  if (read === null) return { problem: `That is not a value for ${setting.label.toLowerCase()}.` };
  const old = await ojtSetting(db, key);
  await db.query(
    `INSERT INTO ojt_settings (key, value, updated_by, updated_at) VALUES ($1, $2, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [key, String(read), actorId]
  );
  return { old, value: read, label: setting.label };
}
