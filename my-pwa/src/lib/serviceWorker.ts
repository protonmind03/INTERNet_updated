import { toast } from "./toast";
import { anyDirty, onDirtyChange } from "./dirtyForms";
import { QUEUE_CHANGED, waitingSteps } from "./offlineQueue";
import { pendingReports, REPORT_QUEUE_CHANGED } from "./offlineReportQueue";

/*
|--------------------------------------------------------------------------
| SERVICE WORKER: REGISTRATION AND SAFE UPDATES (Plan E Task 3)
|--------------------------------------------------------------------------
|
| A new worker installs in the background and waits. Before offering a
| reload, we check both the dirty-form registry (dirtyForms.ts) and the
| offline queues (time-in steps + daily/weekly reports):
|   - If a form has unsaved text OR the queue has unsent items, we show
|     "Update after you send this" without reloading, and re-prompt once
|     both clear (Review Focus #3).
|   - Reload happens ONLY on an explicit tap of "Reload".
|
*/

const WORKER_URL = "/service-worker.js";
const CHECK_EVERY_MS = 15 * 60 * 1000;

let offered: ServiceWorker | null = null;
let deferredWorker: ServiceWorker | null = null;
let deferredNotified = false;
let reloadAsked = false;

async function hasPendingQueue(): Promise<boolean> {
  try {
    const [steps, reports] = await Promise.all([waitingSteps(), pendingReports()]);
    return steps.length > 0 || reports.length > 0;
  } catch {
    return false;
  }
}

async function isBusyWithWork(): Promise<boolean> {
  if (anyDirty()) return true;
  return hasPendingQueue();
}

function showReloadOffer(waiting: ServiceWorker): void {
  if (offered === waiting) return;
  offered = waiting;
  deferredWorker = null;
  deferredNotified = false;
  toast.sticky("Update available. Reload to get the latest version.", {
    label: "Reload",
    onClick: () => {
      reloadAsked = true;
      waiting.postMessage({ type: "SKIP_WAITING" });
    },
  });
}

async function offerUpdate(waiting: ServiceWorker): Promise<void> {
  if (offered === waiting) return;
  if (await isBusyWithWork()) {
    deferredWorker = waiting;
    if (!deferredNotified) {
      deferredNotified = true;
      toast.info("Update ready — we will offer to reload after you finish or send your work.");
    }
    return;
  }
  showReloadOffer(waiting);
}

async function maybeFlushDeferredOffer(): Promise<void> {
  if (!deferredWorker) return;
  if (await isBusyWithWork()) return;
  showReloadOffer(deferredWorker);
}

function watch(registration: ServiceWorkerRegistration): void {
  if (registration.waiting && navigator.serviceWorker.controller) {
    void offerUpdate(registration.waiting);
  }

  registration.addEventListener("updatefound", () => {
    const incoming = registration.installing;
    if (!incoming) return;
    incoming.addEventListener("statechange", () => {
      if (incoming.state === "installed" && navigator.serviceWorker.controller) {
        void offerUpdate(incoming);
      }
    });
  });

  // Re-check whenever drafts or offline queues clear
  onDirtyChange(() => {
    void maybeFlushDeferredOffer();
  });
  window.addEventListener(QUEUE_CHANGED, () => {
    void maybeFlushDeferredOffer();
  });
  window.addEventListener(REPORT_QUEUE_CHANGED, () => {
    void maybeFlushDeferredOffer();
  });

  let lastCheck = Date.now();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !navigator.onLine) return;
    if (Date.now() - lastCheck < CHECK_EVERY_MS) return;
    lastCheck = Date.now();
    registration.update().catch(() => {});
  });
}

export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;

  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!reloadAsked) return;
    reloadAsked = false;
    window.location.reload();
  });

  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register(WORKER_URL)
      .then(watch)
      .catch(() => {
        /* Running over plain HTTP on a LAN, or blocked by browser settings. */
      });
  });
}
