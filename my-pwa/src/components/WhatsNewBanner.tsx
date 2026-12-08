import { useEffect, useState } from "react";
import { API_URL } from "../lib/api";

/*
|--------------------------------------------------------------------------
| WHAT'S NEW BANNER (Plan D Task 10)
|--------------------------------------------------------------------------
|
| Reads the latest section of CHANGES.md via GET /api/whats-new and shows
| a quiet, dismissible banner once per release version.
|
*/

type WhatsNew = { version: string; title: string; items: string[] };
const STORAGE_KEY = "internet_whats_new_dismissed";

export default function WhatsNewBanner() {
  const [notes, setNotes] = useState<WhatsNew | null>(null);
  const [dismissed, setDismissed] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${API_URL}/api/whats-new`, { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: WhatsNew | null) => {
        if (!data || !data.version || data.items.length === 0) return;
        const seen = localStorage.getItem(STORAGE_KEY);
        if (seen !== data.version) {
          setNotes(data);
          setDismissed(false);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  if (dismissed || !notes) return null;

  return (
    <aside
      aria-label="What's new"
      className="fixed bottom-20 right-4 z-40 max-w-md rounded-xl border border-blue-200 bg-blue-50 px-4 py-2.5 text-xs text-slate-800 shadow-lg sm:bottom-4 print:hidden"
    >
      <div className="mx-auto flex max-w-5xl items-center justify-between gap-3">
        <p className="truncate">
          <span className="font-semibold text-[#0A2540]">What&apos;s new:</span> {notes.title}
        </p>
        <button
          type="button"
          onClick={() => {
            localStorage.setItem(STORAGE_KEY, notes.version);
            setDismissed(true);
          }}
          className="shrink-0 rounded px-2 py-0.5 text-xs font-medium text-[#0A2540] hover:bg-blue-100"
        >
          Dismiss
        </button>
      </div>
    </aside>
  );
}
