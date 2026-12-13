import { API_URL, withStudentAuth } from "./api";
import { notifyDataChanged } from "./navCounts";
import { dequeue, enqueue, queued, requeue } from "./offlineStore";
import { markUnreachable, REACHABILITY_CHANGED } from "./reachability";
import { toast } from "./toast";

/*
|--------------------------------------------------------------------------
| TYPED OFFLINE REPORT QUEUE (Plan E Task 2)
|--------------------------------------------------------------------------
|
| Queues daily reports (`daily_report`) and weekly journals (`weekly_report`)
| in IndexedDB (same account-scoped store as offlineQueue.ts) with:
|   - client idempotencyKey so retries / two devices never duplicate
|   - QuotaExceededError fallback: drops photos and keeps text so typed
|     work is never lost on low-storage phones (Review Focus #2)
|   - 409 conflict preservation: keeps local draft + server copy side-by-side
|     for merge without discarding anything
|   - Resends on online, reachability, start, and visibilitychange (iOS-safe;
|     no Background Sync API)
|
*/

export type ReportQueueKind = "daily_report" | "weekly_report";

export type DailyReportPayload = {
  date: string;
  body: string;
  photos?: Blob[];
};

export type WeeklyReportPayload = {
  weekStart: string;
  activities: string;
  learnings: string;
  challenges?: string;
};

export type ReportQueueItem = {
  /** Marker so we distinguish report rows from time-in step rows in the shared IDB queue store. */
  __queueType: "report";
  kind: ReportQueueKind;
  idempotencyKey: string;
  payload: DailyReportPayload | WeeklyReportPayload;
  state: "waiting" | "conflict";
  conflictReason?: "already_submitted" | "already_noted";
  serverCopy?: Record<string, unknown>;
  photosDroppedForQuota?: boolean;
  attempts: number;
  lastError?: string;
  createdAt: string;
};

export type StoredReportQueueItem = {
  id: number;
  data: ReportQueueItem;
};

export const REPORT_QUEUE_CHANGED = "internet-offline-report-queue";

function emitChanged(): void {
  window.dispatchEvent(new Event(REPORT_QUEUE_CHANGED));
}

export function newIdempotencyKey(kind: ReportQueueKind): string {
  const rand =
    typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${kind}-${rand}`;
}

function isReportRow(data: unknown): data is ReportQueueItem {
  return Boolean(data && typeof data === "object" && (data as { __queueType?: unknown }).__queueType === "report");
}

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name || "";
  return name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED";
}

export async function pendingReports(): Promise<StoredReportQueueItem[]> {
  const all = await queued<unknown>("student").catch(() => []);
  const out: StoredReportQueueItem[] = [];
  for (const row of all) {
    if (isReportRow(row.data)) {
      out.push({ id: row.id, data: row.data });
    }
  }
  return out;
}

export function onReportQueueChange(cb: () => void): () => void {
  window.addEventListener(REPORT_QUEUE_CHANGED, cb);
  return () => window.removeEventListener(REPORT_QUEUE_CHANGED, cb);
}

export async function enqueueReport(
  kind: ReportQueueKind,
  payload: DailyReportPayload | WeeklyReportPayload,
  opts?: { idempotencyKey?: string }
): Promise<{ idempotencyKey: string; photosDroppedForQuota: boolean }> {
  const idempotencyKey = opts?.idempotencyKey || newIdempotencyKey(kind);
  const item: ReportQueueItem = {
    __queueType: "report",
    kind,
    idempotencyKey,
    payload,
    state: "waiting",
    attempts: 0,
    createdAt: new Date().toISOString(),
  };

  try {
    await enqueue("student", item);
    emitChanged();
    return { idempotencyKey, photosDroppedForQuota: false };
  } catch (err) {
    // Review Focus #2: if storage quota is full while queuing photos, drop photos and save the text
    const daily = payload as DailyReportPayload;
    if (kind === "daily_report" && Array.isArray(daily.photos) && daily.photos.length > 0 && isQuotaError(err)) {
      const textOnly: ReportQueueItem = {
        ...item,
        payload: { date: daily.date, body: daily.body },
        photosDroppedForQuota: true,
      };
      await enqueue("student", textOnly);
      toast.info("Storage is full on this phone. Your report text was saved to send later; add photos once space is free.");
      emitChanged();
      return { idempotencyKey, photosDroppedForQuota: true };
    }
    throw err;
  }
}

/*
| Audit Y-2: the day's report saves itself (useAutosave) and, while offline,
| also waits in this queue so it is sent even if that day is never opened
| again. The two must not race into a false "already on the server" conflict:
|   - one queued copy per day: a newer offline save replaces the older one;
|   - once the autosave reaches the server, that day's queued copy is dropped;
|   - a 409 whose server copy is the same text counts as delivered (flush).
*/
const sameText = (a: unknown, b: unknown) => String(a ?? "").trim() === String(b ?? "").trim();

async function dailyRowsFor(date: string): Promise<StoredReportQueueItem[]> {
  return (await pendingReports()).filter(
    (row) => row.data.kind === "daily_report" && (row.data.payload as DailyReportPayload).date === date
  );
}

/** Queues the day's latest offline text, replacing a copy of the same day still waiting. */
export async function queueDailyReportDraft(date: string, body: string): Promise<void> {
  for (const row of await dailyRowsFor(date)) {
    if (row.data.state === "waiting") await dequeue(row.id).catch(() => {});
  }
  await enqueueReport("daily_report", { date, body });
}

/**
 * The server now has `savedBody` for this day: a waiting copy is superseded, and
 * a conflict holding the same text is settled. A conflict with other words stays
 * for the trainee to review, so nothing typed is lost.
 */
export async function settleQueuedDailyReport(date: string, savedBody: string): Promise<void> {
  let changed = false;
  for (const row of await dailyRowsFor(date)) {
    const queuedBody = (row.data.payload as DailyReportPayload).body;
    if (row.data.state === "waiting" || sameText(queuedBody, savedBody)) {
      await dequeue(row.id).catch(() => {});
      changed = true;
    }
  }
  if (changed) emitChanged();
}

export async function dismissQueuedReport(rowId: number): Promise<void> {
  await dequeue(rowId).catch(() => {});
  emitChanged();
}

let flushing: Promise<void> | null = null;

export function flushReportQueue(): Promise<void> {
  flushing ??= runFlush().finally(() => {
    flushing = null;
  });
  return flushing;
}

async function runFlush(): Promise<void> {
  if (!localStorage.getItem("student_token")) return;
  const rows = await pendingReports();
  const waiting = rows.filter((r) => r.data.state === "waiting");
  if (waiting.length === 0) return;

  let sentCount = 0;
  let conflictCount = 0;

  for (const row of waiting) {
    const { kind, idempotencyKey, payload } = row.data;
    const endpoint = kind === "daily_report" ? "/api/offline/daily-report" : "/api/offline/weekly-report";
    const body =
      kind === "daily_report"
        ? {
            idempotencyKey,
            date: (payload as DailyReportPayload).date,
            body: (payload as DailyReportPayload).body,
          }
        : {
            idempotencyKey,
            weekStart: (payload as WeeklyReportPayload).weekStart,
            activities: (payload as WeeklyReportPayload).activities,
            learnings: (payload as WeeklyReportPayload).learnings,
            challenges: (payload as WeeklyReportPayload).challenges,
          };

    let res: Response;
    try {
      res = await fetch(
        `${API_URL}${endpoint}`,
        withStudentAuth({
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      );
    } catch {
      markUnreachable();
      await requeue(row.id, {
        ...row.data,
        attempts: row.data.attempts + 1,
        lastError: "Waiting for connection.",
      }).catch(() => {});
      break;
    }

    if (res.status === 401 || res.status === 403) {
      await requeue(row.id, {
        ...row.data,
        attempts: row.data.attempts + 1,
        lastError: "Sign in again to finish sending.",
      }).catch(() => {});
      break;
    }

    if (res.status >= 500) {
      await requeue(row.id, {
        ...row.data,
        attempts: row.data.attempts + 1,
        lastError: `Server error (${res.status}). Will try again.`,
      }).catch(() => {});
      continue;
    }

    const data = (await res.json().catch(() => ({}))) as {
      status?: string;
      reason?: "already_submitted" | "already_noted";
      server?: Record<string, unknown>;
      error?: string;
    };

    if (res.ok && (data.status === "accepted" || data.status === "duplicate")) {
      await dequeue(row.id).catch(() => {});
      sentCount += 1;
      continue;
    }

    // Audit Y-2: the autosave got the same words there first; nothing differs, so it is delivered.
    if (
      res.status === 409 &&
      kind === "daily_report" &&
      data.reason === "already_submitted" &&
      sameText(data.server?.summary, (payload as DailyReportPayload).body)
    ) {
      await dequeue(row.id).catch(() => {});
      sentCount += 1;
      continue;
    }

    if (res.status === 409 && data.status === "conflict") {
      await requeue(row.id, {
        ...row.data,
        state: "conflict",
        conflictReason: data.reason || "already_submitted",
        serverCopy: data.server || {},
        attempts: row.data.attempts + 1,
        lastError:
          data.reason === "already_noted"
            ? "Your supervisor already noted this week's report."
            : "A report for this date is already on the server.",
      }).catch(() => {});
      conflictCount += 1;
      continue;
    }

    // 400 validation error — keep as conflict so nothing typed is silently dropped
    await requeue(row.id, {
      ...row.data,
      state: "conflict",
      attempts: row.data.attempts + 1,
      lastError: data.error || "Could not send this report. Review and try again.",
    }).catch(() => {});
    conflictCount += 1;
  }

  if (sentCount > 0) {
    toast.success(
      sentCount === 1 ? "Your queued report has been sent." : `${sentCount} queued reports have been sent.`
    );
    notifyDataChanged();
  }
  if (conflictCount > 0) {
    toast.error("A queued report needs your review before it can be sent.");
  }
  emitChanged();
}

export function watchOfflineReportQueue(): void {
  const attempt = () => {
    if (localStorage.getItem("student_token")) void flushReportQueue();
  };
  window.addEventListener("online", attempt);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") attempt();
  });
  window.addEventListener("internet-auth-changed", attempt);
  window.addEventListener(REACHABILITY_CHANGED, (event) => {
    if ((event as CustomEvent<boolean | null>).detail === true) attempt();
  });
  attempt();
}
