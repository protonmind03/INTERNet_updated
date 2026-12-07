import { useEffect, useRef, useState } from "react";
import Icon from "./Icon";
import { Button } from "./ui";
import { API_URL, withCoordinatorAuth } from "../lib/api";
import { formatDate } from "../lib/format";
import { saveFile } from "../lib/saveFile";
import { toast } from "../lib/toast";

/*
| Plan A Task 6 (design A §8): a new version of an official form is in use.
| Coordinators and instructors who were told about it see it here, at the top
| of their portal, until they choose "I have read this". The server keeps who
| read what (POST /api/templates/:code/versions/:v/acknowledge); the IT
| Administrator and the Director see who has not.
|
| Read when the portal opens and again every ten minutes, quietly: no
| "updated" stamp, nothing that blinks. Nothing to show, nothing drawn.
|
| Every coordinator and instructor page draws its own layout, so this is
| mounted again on each page change. What was read last (and when) is kept
| for the whole tab, outside the component: a new page draws the same banner
| at once, in the same place, and asks the server only when ten minutes have
| passed since the last read.
*/

type Notice = {
  code: string;
  title: string;
  version: string;
  psu_revision: string | null;
  change_summary: string;
  published_at: string;
};

const REFRESH_MS = 10 * 60_000;
const keyOf = (notice: Notice) => `${notice.code} v${notice.version}`;
const path = (notice: Notice) => `/api/templates/${encodeURIComponent(notice.code)}/versions/${encodeURIComponent(notice.version)}`;

/** The last read, for the whole tab (every mount shares it), and whose it was. */
let kept: { who: string | null; at: number; notices: Notice[] } | null = null;

const signedIn = () => localStorage.getItem("coordinator_token");

/** The last read, when it was this person's (another sign-in on the tab starts over). */
function last() {
  return kept && kept.who === signedIn() ? kept : null;
}

/** Keeps a read as `who`'s: the sign-in noted before the read was sent. */
function remember(who: string | null, notices: Notice[]) {
  kept = { who, at: Date.now(), notices };
}

/** Drops one notice from what is kept, without counting as a fresh read. */
function forget(key: string) {
  const now = last();
  if (now) kept = { ...now, notices: now.notices.filter((item) => keyOf(item) !== key) };
}

/** The new versions this person has not read yet, or null when they cannot be read now (kept as shown). */
async function readNotices(): Promise<Notice[] | null> {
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

/** After the last notice is read the banner is gone: the keyboard goes on to the page itself. */
function focusPage() {
  const main = document.querySelector("main");
  const target = main?.querySelector<HTMLElement>("h1") ?? main;
  if (!target) return;
  if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
  target.focus({ preventScroll: true });
}

export default function TemplateNotice() {
  // What this tab read last, drawn at once: no gap, then a banner pushing the page down.
  const [notices, setNotices] = useState<Notice[]>(() => last()?.notices ?? []);
  const [busy, setBusy] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let live = true;
    const read = () => {
      // Whose read this is, noted before it is sent: a sign-out and another sign-in on
      // this tab while it is on its way must not get the previous person's notices.
      const who = signedIn();
      void readNotices().then((next) => {
        if (!next || signedIn() !== who) return;
        remember(who, next);
        if (live) setNotices(next);
      });
    };
    // Ten minutes after the last read, whichever page made it.
    const before = last();
    const wait = before ? Math.max(0, REFRESH_MS - (Date.now() - before.at)) : 0;
    let timer: number | undefined;
    const first = window.setTimeout(() => {
      read();
      timer = window.setInterval(read, REFRESH_MS);
    }, wait);
    return () => {
      live = false;
      window.clearTimeout(first);
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, []);

  /** Takes one notice off the banner (and off what the tab keeps), keeping the keyboard's place. */
  const drop = (notice: Notice) => {
    const key = keyOf(notice);
    forget(key);
    // The tab's copy is the newest (a quiet read may have landed while this was saving).
    const left = last()?.notices ?? notices.filter((item) => keyOf(item) !== key);
    setNotices(left);
    // The button is gone: the heading when the banner stays, the page when it does not.
    window.requestAnimationFrame(() => (left.length ? heading.current?.focus() : focusPage()));
  };

  const acknowledge = async (notice: Notice) => {
    setBusy(keyOf(notice));
    try {
      const response = await fetch(`${API_URL}${path(notice)}/acknowledge`, withCoordinatorAuth({ method: "POST" }));
      if (response.status === 409) {
        // A newer version replaced it: nothing was recorded, and there is nothing left to read.
        drop(notice);
        toast.info(`${keyOf(notice)} is no longer in force. A newer version is in use now.`);
        return;
      }
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { message?: string };
        toast.error(body.message || "That did not go through. Try again.");
        return;
      }
      drop(notice);
      toast.success(`Thank you. ${keyOf(notice)} is marked as read.`);
    } catch {
      toast.error("You seem to be offline. Try again when you are back.");
    } finally {
      setBusy(null);
    }
  };

  const open = async (notice: Notice) => {
    try {
      await saveFile(`${API_URL}${path(notice)}/file`, withCoordinatorAuth(), `${keyOf(notice)}.docx`);
    } catch {
      toast.error("The form could not be downloaded. Try again.");
    }
  };

  if (!notices.length) return null;

  return (
    <section
      aria-labelledby="template-notice-heading"
      className="mb-4 rounded-xl border border-l-4 border-(--role-hairline) bg-white px-4 py-3 text-(--role-ink) print:hidden"
      // The portal's brass marks what is current (brand.css --role-accent).
      style={{ borderLeftColor: "var(--role-accent)" }}
    >
      <h2 id="template-notice-heading" ref={heading} tabIndex={-1} className="flex items-center gap-2 text-sm font-semibold outline-none">
        <Icon name="document" size={16} className="shrink-0" />
        {notices.length === 1 ? "A form has a new version" : `${notices.length} forms have a new version`}
      </h2>
      <ul className="mt-2 divide-y divide-slate-200">
        {notices.map((notice) => (
          <li key={keyOf(notice)} className="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <p className="text-sm font-semibold">
                {notice.code} v{notice.version}
                <span className="font-normal"> · {notice.title}</span>
              </p>
              <p className="mt-0.5 break-words text-sm">{notice.change_summary}</p>
              <p className="mt-0.5 text-xs text-slate-600">
                In use from {formatDate(notice.published_at)}
                {notice.psu_revision ? ` · ${notice.psu_revision}` : ""}
              </p>
            </div>
            <div className="flex shrink-0 gap-2">
              <Button size="sm" variant="secondary" icon="download" onClick={() => void open(notice)} aria-label={`Download ${keyOf(notice)}`}>
                Open
              </Button>
              <Button
                size="sm"
                variant="gold"
                icon="check"
                busy={busy === keyOf(notice)}
                busyLabel="Saving"
                onClick={() => void acknowledge(notice)}
                aria-label={`I have read ${keyOf(notice)}`}
              >
                I have read this
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
