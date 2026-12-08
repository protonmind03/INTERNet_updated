import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import Icon from "./Icon";
import { Button } from "./ui";
import { formatDate } from "../lib/format";
import {
  acknowledgeNotice,
  FORM_NOTICES_PATH,
  lastRead,
  noticeKey as keyOf,
  openNotice,
  refreshNotices,
  REFRESH_MS,
  subscribeNotices,
  type Notice,
} from "../lib/templateNotices";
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
| for the whole tab in lib/templateNotices.ts, shared with the Form notices
| page (Task 9): a new page draws the same banner at once, in the same place,
| and asks the server only when ten minutes have passed since the last read.
| On Form notices itself the banner is not drawn: that page is the full list.
*/

/** After the last notice is read the banner is gone: the keyboard goes on to the page itself. */
function focusPage() {
  const main = document.querySelector("main");
  const target = main?.querySelector<HTMLElement>("h1") ?? main;
  if (!target) return;
  if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
  target.focus({ preventScroll: true });
}

export default function TemplateNotice() {
  const { pathname } = useLocation();
  // What this tab read last, drawn at once: no gap, then a banner pushing the page down.
  const [notices, setNotices] = useState<Notice[]>(() => lastRead()?.notices ?? []);
  const [busy, setBusy] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => subscribeNotices(setNotices), []);

  useEffect(() => {
    // Ten minutes after the last read, whichever page (or the Form notices list) made it.
    const before = lastRead();
    const wait = before ? Math.max(0, REFRESH_MS - (Date.now() - before.at)) : 0;
    let timer: number | undefined;
    const first = window.setTimeout(() => {
      void refreshNotices();
      timer = window.setInterval(() => void refreshNotices(), REFRESH_MS);
    }, wait);
    return () => {
      window.clearTimeout(first);
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, []);

  /** After one is taken off, keeps the keyboard's place: the heading when the banner stays, the page when it does not. */
  const placeFocus = () => {
    const left = lastRead()?.notices ?? [];
    window.requestAnimationFrame(() => (left.length ? heading.current?.focus() : focusPage()));
  };

  const acknowledge = async (notice: Notice) => {
    setBusy(keyOf(notice));
    try {
      const outcome = await acknowledgeNotice(notice);
      if (outcome.ok) {
        placeFocus();
        toast.success(outcome.text);
      } else if (outcome.gone) {
        placeFocus();
        toast.info(outcome.text);
      } else toast.error(outcome.text);
    } finally {
      setBusy(null);
    }
  };

  const open = async (notice: Notice) => {
    try {
      await openNotice(notice);
    } catch {
      toast.error("The form could not be downloaded. Try again.");
    }
  };

  if (!notices.length || pathname === FORM_NOTICES_PATH) return null;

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
                Download
              </Button>
              <Button
                size="sm"
                variant="gold"
                icon="check"
                busy={busy === keyOf(notice)}
                busyLabel="Saving"
                onClick={() => void acknowledge(notice)}
                aria-label={`I have read this: ${keyOf(notice)}`}
              >
                I have read this
              </Button>
            </div>
          </li>
        ))}
      </ul>
      {pathname.startsWith("/coordinator/") && (
        <Link to={FORM_NOTICES_PATH} className="mt-1 inline-flex min-h-11 items-center text-sm font-semibold underline-offset-2 hover:underline">
          All form notices
        </Link>
      )}
    </section>
  );
}
