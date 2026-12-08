import { useCallback, useEffect, useState } from "react";
import {
  dismissQueuedReport,
  flushReportQueue,
  onReportQueueChange,
  pendingReports,
  type DailyReportPayload,
  type StoredReportQueueItem,
  type WeeklyReportPayload,
} from "../lib/offlineReportQueue";
import { toast } from "../lib/toast";

/*
|--------------------------------------------------------------------------
| QUEUE STATUS PANEL (Plan E Task 2)
|--------------------------------------------------------------------------
|
| Shows queued daily/weekly reports ("Waiting to send") and any 409 conflicts
| side-by-side with the server version so the trainee can copy or merge their
| local text without losing anything.
|
*/

export default function QueueStatus() {
  const [items, setItems] = useState<StoredReportQueueItem[]>([]);
  const [retrying, setRetrying] = useState(false);

  const reload = useCallback(() => {
    void pendingReports().then(setItems);
  }, []);

  useEffect(() => {
    reload();
    return onReportQueueChange(reload);
  }, [reload]);

  if (items.length === 0) return null;

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Your offline text was copied.");
    } catch {
      toast.info("Select and copy your text directly from the box.");
    }
  };

  return (
    <section
      aria-label="Queued reports"
      className="rounded-2xl border border-amber-200 bg-amber-50/80 p-4 shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-bold text-amber-950">
            Waiting to send ({items.length})
          </h2>
          <p className="text-xs text-amber-900/80">
            Saved on this device. These will send automatically once you are back online.
          </p>
        </div>
        <button
          type="button"
          disabled={retrying}
          onClick={() => {
            setRetrying(true);
            void flushReportQueue().finally(() => {
              setRetrying(false);
              reload();
            });
          }}
          className="min-h-11 rounded-xl border border-amber-300 bg-white px-3.5 text-xs font-semibold text-amber-950 hover:bg-amber-100 disabled:opacity-50"
        >
          {retrying ? "Sending…" : "Try sending now"}
        </button>
      </div>

      <ul className="mt-3 space-y-2.5">
        {items.map(({ id, data }) => {
          const isDaily = data.kind === "daily_report";
          const label = isDaily
            ? `Daily report (${(data.payload as DailyReportPayload).date})`
            : `Weekly report (week of ${(data.payload as WeeklyReportPayload).weekStart})`;
          const localText = isDaily
            ? (data.payload as DailyReportPayload).body
            : (data.payload as WeeklyReportPayload).activities;
          const serverText = isDaily
            ? String(data.serverCopy?.summary ?? "")
            : String(data.serverCopy?.activities ?? "");

          return (
            <li
              key={id}
              className="rounded-xl border border-amber-200/80 bg-white p-3 text-xs text-slate-800"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-slate-900">{label}</span>
                <span
                  className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                    data.state === "conflict"
                      ? "bg-rose-100 text-rose-800"
                      : "bg-amber-100 text-amber-900"
                  }`}
                >
                  {data.state === "conflict" ? "Needs review" : "Waiting to send"}
                </span>
              </div>

              {data.photosDroppedForQuota && (
                <p className="mt-1.5 text-amber-800">
                  Storage was full, so only the text was saved. Add photos again once space is free.
                </p>
              )}

              {data.lastError && <p className="mt-1 text-rose-700">{data.lastError}</p>}

              {data.state === "conflict" && (
                <div className="mt-2.5 grid gap-2 sm:grid-cols-2">
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
                    <p className="font-semibold text-slate-700">Your offline version</p>
                    <p className="mt-1 whitespace-pre-line text-slate-600">{localText}</p>
                  </div>
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
                    <p className="font-semibold text-slate-700">Already on server</p>
                    <p className="mt-1 whitespace-pre-line text-slate-600">
                      {serverText || "(No text on server)"}
                    </p>
                  </div>
                </div>
              )}

              {data.state === "conflict" && (
                <div className="mt-2.5 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void copyText(localText)}
                    className="min-h-10 rounded-lg border border-slate-300 bg-white px-3 font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    Copy my offline text
                  </button>
                  <button
                    type="button"
                    onClick={() => void dismissQueuedReport(id)}
                    className="min-h-10 rounded-lg border border-rose-200 bg-rose-50 px-3 font-semibold text-rose-700 hover:bg-rose-100"
                  >
                    Dismiss conflict
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
