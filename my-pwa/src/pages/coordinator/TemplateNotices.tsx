import { useEffect, useRef, useState } from "react";
import { Button, Card, EmptyState, SkeletonRows } from "../../components/ui";
import CoordinatorLayout from "../../layouts/CoordinatorLayout";
import { formatDate } from "../../lib/format";
import { acknowledgeNotice, lastRead, noticeKey, openNotice, refreshNotices, REFRESH_MS, subscribeNotices, type Notice } from "../../lib/templateNotices";
import { toast } from "../../lib/toast";

/*
|--------------------------------------------------------------------------
| FORM NOTICES (Plan A, Task 9; design A §8)
|--------------------------------------------------------------------------
|
| Every new version of an official form this coordinator was told about and
| has not read yet, with what changed, the Word file and "I have read this".
| The list is the one the banner on every other page shows
| (lib/templateNotices.ts): reading one here takes it off the banner too.
| What was read on this visit stays below, so the page does not jump.
|
*/

export default function CoordinatorTemplateNotices() {
  const [notices, setNotices] = useState<Notice[] | null>(() => lastRead()?.notices ?? null);
  const [read, setRead] = useState<Notice[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => subscribeNotices(setNotices), []);

  useEffect(() => {
    // Fresh when the last read is old (or there is none); quietly, like the banner.
    const before = lastRead();
    if (before && Date.now() - before.at < REFRESH_MS) return;
    void refreshNotices().then((ok) => {
      if (!ok && !lastRead()) setFailed(true);
    });
  }, []);

  const acknowledge = async (notice: Notice) => {
    setBusy(noticeKey(notice));
    try {
      const outcome = await acknowledgeNotice(notice);
      if (outcome.ok) {
        setRead((now) => [notice, ...now]);
        toast.success(outcome.text);
        window.requestAnimationFrame(() => heading.current?.focus());
      } else if (outcome.gone) {
        toast.info(outcome.text);
        window.requestAnimationFrame(() => heading.current?.focus());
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

  return (
    <CoordinatorLayout title="Form notices">
      <div className="max-w-3xl space-y-4">
        <p className="max-w-[65ch] text-sm text-slate-600">
          When the OJT office puts a new version of an official form in use, it shows here until you have read it. Trainees who started a form on the earlier version keep it.
        </p>
        <Card className="overflow-hidden">
          <h2 ref={heading} tabIndex={-1} className="border-b border-slate-100 px-4 py-3 text-[16px] font-bold text-slate-900 outline-none">
            Not read yet
          </h2>
          {notices === null ? (
            failed ? (
              <p className="px-4 py-4 text-sm text-slate-700">The notices could not be loaded. Check your connection; they are read again when you come back.</p>
            ) : (
              <div className="p-4">
                <SkeletonRows rows={3} />
              </div>
            )
          ) : notices.length === 0 ? (
            <EmptyState icon="check" title="You have read every new version" description="A new version of a form shows here when it is put in use." />
          ) : (
            <ul className="divide-y divide-slate-100" aria-label="Forms with a new version">
              {notices.map((notice) => (
                <li key={noticeKey(notice)} className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <p className="font-semibold text-(--role-ink)">
                      {notice.code} v{notice.version}
                    </p>
                    <p className="text-sm text-slate-600">{notice.title}</p>
                    <p className="mt-1 break-words text-[15px] text-slate-900">{notice.change_summary}</p>
                    <p className="mt-1 text-xs text-slate-600">
                      In use from {formatDate(notice.published_at)}
                      {notice.psu_revision ? `, ${notice.psu_revision}` : ""}
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-2">
                    <Button size="sm" variant="secondary" icon="download" onClick={() => void open(notice)} aria-label={`Download ${noticeKey(notice)}`}>
                      Download
                    </Button>
                    <Button
                      size="sm"
                      variant="gold"
                      icon="check"
                      busy={busy === noticeKey(notice)}
                      busyLabel="Saving"
                      onClick={() => void acknowledge(notice)}
                      aria-label={`I have read this: ${noticeKey(notice)}`}
                    >
                      I have read this
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
        {read.length > 0 && (
          <Card className="overflow-hidden">
            <h2 className="border-b border-slate-100 px-4 py-3 text-[16px] font-bold text-slate-900">Read just now</h2>
            <ul className="divide-y divide-slate-100">
              {read.map((notice) => (
                <li key={noticeKey(notice)} className="px-4 py-3 text-sm text-slate-800">
                  {notice.code} v{notice.version}, {notice.title}
                </li>
              ))}
            </ul>
          </Card>
        )}
      </div>
    </CoordinatorLayout>
  );
}
