import { API_URL, withRoleAuth } from "../../../lib/api";
import { formatPh } from "../../../lib/phTime";
import { saveFile } from "../../../lib/saveFile";

/*
|--------------------------------------------------------------------------
| FORM TEMPLATES: THE SCREENS' CALLS (Plan A, Task 9)
|--------------------------------------------------------------------------
|
| Shared by the IT Administrator's screens (pages/admin/templates/) and the
| OJT Director's (pages/director/TemplateApprovals.tsx); the server
| (backend/src/routes/templates.ts) decides what each may do. Nothing is
| kept on the device. A refusal is turned into a short plain sentence
| (plainError): never a code.
|
*/

export type Reviewer = "admin" | "director";

export type Status = "draft" | "pending_approval" | "published" | "archived" | "purged";

export type Schedule = {
  state: "scheduled" | "failed" | "cleared" | null;
  effective_at: string | null;
  failed_at: string | null;
  reason: string | null;
};

export type Version = {
  id: number;
  code: string;
  title: string;
  version: string;
  psu_revision: string | null;
  psu_revision_date: string | null;
  status: Status;
  sha256: string | null;
  size_bytes: number | null;
  field_schema: { name: string; label: string; unknownSource?: boolean; unsupportedTag?: boolean }[] | null;
  change_summary: string;
  supersedes_version_id: number | null;
  edited_from: number | null;
  uploaded_by_kind: string | null;
  uploaded_by_id: string | null;
  uploaded_at: string;
  submitted_at: string | null;
  approved_by_kind: string | null;
  approved_by_id: string | null;
  approved_at: string | null;
  approval_reason: string | null;
  approval_fallback: boolean;
  effective_at: string | null;
  published_at: string | null;
  archived_at: string | null;
  purge_after: string | null;
  purged_at: string | null;
  legal_hold: boolean;
  backup_verified_at: string | null;
  has_file: boolean;
  has_backup: boolean;
  scheduled: boolean;
  schedule?: Schedule;
};

export type History = {
  template: { code: string; title: string; campus_id: number | null };
  versions: Version[];
  director_active?: boolean;
};

export type LibraryRow = {
  code: string;
  title: string;
  audience: string[];
  campus_id: number | null;
  published: { id: number; version: string; psu_revision: string | null; psu_revision_date: string | null; published_at: string } | null;
  drafts: number;
  pending: number;
  told: number;
  acknowledged: number;
};

export type ChangeReport = {
  against: { id: number; version: string } | null;
  lines: string[];
  report: { fieldsAdded: string[]; fieldsRemoved: string[]; fieldsRenamed: { from: string; to: string }[] } | null;
  publishBlock: { blocked: boolean; fields: string[]; openRows: Record<string, number> };
};

export type Acknowledgements = {
  told: number;
  acknowledged: number;
  waiting: { account_id: string; name: string | null; told_at: string | null; reminders: number }[];
  done: { account_id: string; name: string | null; acknowledged_at: string | null }[];
};

export type Failure = Error & { code?: string; status?: number };

/** Short plain words for the refusals a person can meet on these screens; anything else: the server's own sentence. */
const PLAIN: Record<string, string> = {
  STALE: "Another version went into force after this one was sent, so its change report is out of date. Send it back to draft and submit it again.",
  NOT_IN_FORCE: "This version is no longer in force. A newer version is in use now.",
  WRONG_STATUS: "This version has changed since the page was opened. Reload to see where it stands.",
  ALREADY_APPROVED: "This version is already approved. It waits for its date.",
  CONFIRMATION_MISMATCH: "The typed words do not match. Type them exactly as shown.",
  REASON_REQUIRED: "Give a reason of at least 10 characters.",
  OWN_UPLOAD: "You uploaded or edited this version, so someone else must approve it.",
  DIRECTOR_APPROVES: "An OJT Director account is active, so the Director approves this.",
  DIRECTOR_APPROVES_SEED: "This version came with the app, so only the OJT Director can approve it.",
  FALLBACK_SAME_PERSON: "Your account was made by someone who worked on this version, so only the OJT Director can approve it.",
  FALLBACK_ACCOUNT_TOO_NEW: "Your account was made after this version was uploaded, so only the OJT Director can approve it.",
  NO_FILE: "This version's file is not on the server. Restore it from its backup to see it.",
  NO_BACKUP: "This version has no backup to restore from.",
  NO_BACKUP_STORE: "No backup store is set up on this server, so nothing can be restored.",
  BACKUP_FAILED: "The backup could not be read back intact, so nothing was restored.",
  NOT_PURGED: "This version's file is still on the server; there is nothing to restore.",
  NOT_READY: "This version cannot be used yet: its fields could not all be read.",
  FIELDS_IN_USE: "This version drops fields that forms still being filled use. Map each one before publishing.",
  VERSION_EXISTS: "That version number is taken. Leave it empty to get the next one.",
  CONFLICT: "Someone else changed this at the same moment. Reload and try again.",
  BAD_DATE: "Choose a date and a time.",
  NOT_FOUND: "That form or version was not found.",
  FORBIDDEN: "You cannot do that from this account.",
  TOO_MANY: "Too many at once. Wait a minute and try again.",
};

export function plainError(error: unknown, fallback = "That did not work. Check your connection and try again."): string {
  const failure = error as Failure;
  if (failure?.code && PLAIN[failure.code]) return PLAIN[failure.code];
  if (failure?.code === "REJECTED") return failure.message || "The file was refused.";
  if (failure instanceof TypeError) return "You seem to be offline. Try again when you are back.";
  return failure?.message || fallback;
}

async function fail(response: Response): Promise<Failure> {
  const data = await response.json().catch(() => ({}));
  const failure: Failure = new Error(typeof data.message === "string" && data.message ? data.message : "That did not work. Try again.");
  if (typeof data.code === "string") failure.code = data.code;
  failure.status = response.status;
  Object.assign(failure, { details: data });
  return failure;
}

/** A call to the templates API as `role`. JSON in, JSON out; FormData sent as it is. */
export async function templatesCall<T>(role: Reviewer, path: string, options: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const form = options.body instanceof FormData;
  const response = await fetch(
    `${API_URL}${path}`,
    withRoleAuth(role, {
      method: options.method ?? "GET",
      signal: options.signal,
      ...(options.body === undefined
        ? {}
        : form
          ? { body: options.body as FormData }
          : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(options.body) }),
    })
  );
  if (!response.ok) throw await fail(response);
  return (await response.json()) as T;
}

export const versionPath = (code: string, version: string) => `/api/templates/${encodeURIComponent(code)}/versions/${encodeURIComponent(version)}`;

/** The version's own .docx, or the sample-filled one. */
export function downloadVersion(role: Reviewer, code: string, version: string, sample = false): Promise<void> {
  const path = `${versionPath(code, version)}/${sample ? "preview?format=docx" : "file"}`;
  return saveFile(`${API_URL}${path}`, withRoleAuth(role), `${code} v${version}${sample ? " sample" : ""}.docx`);
}

export const STATUS_WORDS: Record<Status, string> = {
  draft: "Draft",
  pending_approval: "Waiting for approval",
  published: "In force",
  archived: "Archived",
  purged: "File deleted",
};

export const STATUS_TONE: Record<Status, "good" | "waiting" | "bad" | "neutral" | "info"> = {
  draft: "neutral",
  pending_approval: "waiting",
  published: "good",
  archived: "neutral",
  purged: "neutral",
};

/** A version's status as the screens say it (an approved one waiting for its date reads "Scheduled"). */
export function statusWords(version: Pick<Version, "status" | "scheduled">): string {
  return version.scheduled ? "Scheduled" : STATUS_WORDS[version.status];
}

/** "Dec 8, 2026, 8:00 AM" in Manila time. */
export function manilaDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return formatPh(date, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

const trimmed = (value: string | null | undefined) => (value ?? "").trim();

/**
 * D-03 (ruling I2), as the screen shows it: everyone who uploaded or edited this version
 * or a draft it was made from, back to the last version that has been in force. The
 * server checks the same walk; the screen only hides what it would refuse.
 */
export function makersOf(version: Version, all: Version[]): { kind: string | null; id: string | null }[] {
  const byId = new Map(all.map((v) => [v.id, v]));
  const makers: { kind: string | null; id: string | null }[] = [];
  let at: Version | undefined = version;
  let depth = 0;
  while (at && depth < 500) {
    makers.push({ kind: at.uploaded_by_kind, id: at.uploaded_by_id });
    const from: Version | undefined = at.edited_from ? byId.get(at.edited_from) : undefined;
    if (!from || from.published_at) break;
    at = from;
    depth += 1;
  }
  return makers;
}

/** Whether `me` made this version (or a draft it was made from). */
export function madeBy(version: Version, all: Version[], me: { role: Reviewer; id: string }): boolean {
  return makersOf(version, all).some((m) => m.kind === me.role && trimmed(m.id) !== "" && trimmed(m.id) === trimmed(me.id));
}

export type ApprovalRight = { can: true; fallback: boolean } | { can: false; why: string };

/** Whether `me` may approve (publish, schedule, reject, roll back to) this version, and whether as the fallback. */
export function approvalRight(version: Version, history: History, me: { role: Reviewer; id: string }): ApprovalRight {
  if (madeBy(version, history.versions, me)) return { can: false, why: "You uploaded or edited this version, so someone else approves it." };
  if (me.role === "director") return { can: true, fallback: false };
  if (history.director_active) return { can: false, why: "The OJT Director approves it." };
  if (makersOf(version, history.versions).some((m) => m.kind !== "admin")) {
    return { can: false, why: "It came with the app, so only the OJT Director can approve it." };
  }
  return { can: true, fallback: true };
}

/** The exact words the approver types. */
export const publishWords = (code: string, version: string) => `PUBLISH ${code} v${version}`;
export const rollbackWords = (code: string, version: string) => `ROLLBACK ${code} v${version}`;

/** Manila 08:00 of the next day, as the date and time inputs want them (T6 M3: notices go out in the daytime). */
export function suggestedStart(now = new Date()): { date: string; time: string } {
  const tomorrow = new Date(now.getTime() + 24 * 3600_000);
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(tomorrow);
  return { date, time: "08:00" };
}

/** A Manila date and time ("2026-12-09", "08:00") as an ISO instant (Manila is UTC+8 all year). */
export const manilaInstant = (date: string, time: string) => `${date}T${time}:00+08:00`;

/** An instant as the Manila date and time the inputs want ("2027-01-06", "08:00"), whatever the device's clock zone. */
export function manilaParts(value: string | Date): { date: string; time: string } {
  const at = new Date(value);
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(at);
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Manila", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
  return { date, time };
}

/**
 * Where a date field starts (T9 M1): the date already proposed or set for the version, in Manila
 * time, while it is still ahead; otherwise tomorrow 08:00 (suggestedStart).
 */
export function startFields(effectiveAt: string | null | undefined, now = new Date()): { date: string; time: string } {
  if (effectiveAt) {
    const at = new Date(effectiveAt);
    if (!Number.isNaN(at.getTime()) && at.getTime() > now.getTime()) return manilaParts(at);
  }
  return suggestedStart(now);
}

/** Whether a Manila date and time is already past (T9 N3: a "schedule" for then would go into force at once). Empty counts as not chosen, not past. */
export function manilaPast(date: string, time: string, now = new Date()): boolean {
  if (!date || !time) return false;
  const at = new Date(manilaInstant(date, time)).getTime();
  return !Number.isNaN(at) && at <= now.getTime();
}

/** Today's date in Manila, for a date input's `min`. */
export const manilaToday = (now = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(now);

/** What a version's records and outputs stay on (T7 M8), in one line. */
export const PINNING_NOTE =
  "Forms already started stay on the version they started on. Uploaded scans are kept with the version in force when they were uploaded, not the paper they show.";

/** What each blocked field becomes (T9 M2, shared by Send for approval and Roll back): "" for nothing, or a field of the version going into force. Not chosen: absent. */
export type MappingChoice = Record<string, string>;

/** Whether every blocked field has a choice. */
export const allMapped = (blocked: string[], choices: MappingChoice) => blocked.every((field) => choices[field] !== undefined);

/** The request's mappings: one {from, to} per blocked field ("" is nothing). */
export const mappingsOf = (blocked: string[], choices: MappingChoice) => blocked.map((from) => ({ from, to: choices[from] || null }));
