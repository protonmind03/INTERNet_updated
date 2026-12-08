import { API_URL, withCoordinatorAuth } from "./api";
import { saveFile } from "./saveFile";

/*
|--------------------------------------------------------------------------
| NEW VERSIONS OF THE OFFICIAL FORMS, FOR FACULTY (Plan A, Tasks 6 and 9)
|--------------------------------------------------------------------------
|
| What a coordinator or instructor has been told about and not yet read
| (GET /api/templates/notices), kept for the whole tab so the banner on
| every page (components/TemplateNotice.tsx) and the Form notices page
| (pages/coordinator/TemplateNotices.tsx) show the same thing at once and
| stay in step: "I have read this" on one takes it off the other.
|
| Read again quietly every ten minutes at most (whichever of them asks):
| no "updated" stamp, nothing that blinks. A read is kept as the signed-in
| person's: another sign-in on the tab starts over, and a read that was on
| its way while the person changed is dropped.
|
*/

export type Notice = {
  code: string;
  title: string;
  version: string;
  psu_revision: string | null;
  change_summary: string;
  published_at: string;
};

/** The coordinator's full list (Task 9); the banner is not drawn there. */
export const FORM_NOTICES_PATH = "/coordinator/form-notices";

export const REFRESH_MS = 10 * 60_000;
export const noticeKey = (notice: Notice) => `${notice.code} v${notice.version}`;
const path = (notice: Notice) => `/api/templates/${encodeURIComponent(notice.code)}/versions/${encodeURIComponent(notice.version)}`;

/** The last read, for the whole tab (every mount shares it), and whose it was. */
let kept: { who: string | null; at: number; notices: Notice[] } | null = null;
const listeners = new Set<(notices: Notice[]) => void>();

export const signedIn = () => localStorage.getItem("coordinator_token");

/** The last read, when it was this person's. */
export function lastRead() {
  return kept && kept.who === signedIn() ? kept : null;
}

function tell() {
  const now = lastRead();
  if (now) for (const listener of listeners) listener(now.notices);
}

/** Called with the notices each time they change (a read, an acknowledgement). Returns the unsubscribe. */
export function subscribeNotices(listener: (notices: Notice[]) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Keeps a read as `who`'s: the sign-in noted before the read was sent. */
function remember(who: string | null, notices: Notice[]) {
  kept = { who, at: Date.now(), notices };
  tell();
}

/** Drops one notice from what is kept, without counting as a fresh read. */
export function forgetNotice(key: string) {
  const now = lastRead();
  if (now) kept = { ...now, notices: now.notices.filter((item) => noticeKey(item) !== key) };
  tell();
}

/** The new versions this person has not read yet, or null when they cannot be read now. */
async function fetchNotices(): Promise<Notice[] | null> {
  try {
    const response = await fetch(`${API_URL}/api/templates/notices`, withCoordinatorAuth());
    if (!response.ok) return null;
    const body = (await response.json()) as { notices?: Notice[] };
    return Array.isArray(body.notices) ? body.notices : [];
  } catch {
    // Offline or the server is away: try again later.
    return null;
  }
}

/** Reads the notices now and keeps them (for whoever was signed in when it was sent). Resolves false when it could not. */
export async function refreshNotices(): Promise<boolean> {
  const who = signedIn();
  const next = await fetchNotices();
  if (!next || signedIn() !== who) return false;
  remember(who, next);
  return true;
}

export type AckOutcome = { ok: true; text: string } | { ok: false; gone: boolean; text: string };

/** "I have read this". A version no longer in force (409) is dropped too: there is nothing left to read. */
export async function acknowledgeNotice(notice: Notice): Promise<AckOutcome> {
  try {
    const response = await fetch(`${API_URL}${path(notice)}/acknowledge`, withCoordinatorAuth({ method: "POST" }));
    if (response.status === 409) {
      forgetNotice(noticeKey(notice));
      return { ok: false, gone: true, text: `${noticeKey(notice)} is no longer in force. A newer version is in use now.` };
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { message?: string };
      return { ok: false, gone: false, text: body.message || "That did not go through. Try again." };
    }
    forgetNotice(noticeKey(notice));
    return { ok: true, text: `Thank you. ${noticeKey(notice)} is marked as read.` };
  } catch {
    return { ok: false, gone: false, text: "You seem to be offline. Try again when you are back." };
  }
}

/** The version's Word file. */
export function openNotice(notice: Notice): Promise<void> {
  return saveFile(`${API_URL}${path(notice)}/file`, withCoordinatorAuth(), `${noticeKey(notice)}.docx`);
}
