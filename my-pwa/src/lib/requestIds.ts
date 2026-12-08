import { API_URL } from "./api";
import { reportClientError } from "./clientErrors";

/*
|--------------------------------------------------------------------------
| RECENT REQUEST IDS & SERVICE WORKER ERROR LISTENER (Plan D Task 7)
|--------------------------------------------------------------------------
|
| Keeps the last 5 x-request-id headers returned by the API in memory only
| (never persisted), so the "Report a problem" button can attach them for
| correlation without any personal data.
|
*/

const MAX_IDS = 5;
const recentIds: string[] = [];
let trackerInstalled = false;

export function recordRequestId(id: string | null | undefined): void {
  if (!id) return;
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > 64) return;
  if (recentIds[recentIds.length - 1] === trimmed) return;
  recentIds.push(trimmed);
  if (recentIds.length > MAX_IDS) {
    recentIds.shift();
  }
}

export function getRecentRequestIds(): string[] {
  return [...recentIds];
}

export function installRequestIdTracker(): void {
  if (trackerInstalled || typeof window === "undefined" || typeof window.fetch !== "function") return;
  trackerInstalled = true;
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const response = await originalFetch(input, init);
    try {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(API_URL) || url.startsWith("/api/")) {
        recordRequestId(response.headers.get("x-request-id"));
      }
    } catch {
      // Never interfere with app requests.
    }
    return response;
  };

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (event) => {
      const data = event.data as { type?: string; message?: unknown; stack?: unknown } | null;
      if (data?.type !== "SW_ERROR") return;
      const err = new Error(typeof data.message === "string" ? data.message : "Service worker error");
      if (typeof data.stack === "string") err.stack = data.stack;
      reportClientError(err, null, "service_worker");
    });
  }
}
