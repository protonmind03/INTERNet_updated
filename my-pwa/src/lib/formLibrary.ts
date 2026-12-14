import { useEffect, useState } from "react";
import { API_URL, withRoleAuth } from "./api";
import { currentOwner, savedFetch, type OfflineRole } from "./offlineStore";
import type { FillData } from "./formsCore";
import { TEMPLATE_CACHE } from "./formTemplateCache";

/*
|--------------------------------------------------------------------------
| FORMS FROM THE LIBRARY (Plan A, Task 7)
|--------------------------------------------------------------------------
|
| A university form whose template has a version in force is filled from
| that version's own Word file (forms-core, the same code as the admin's
| preview), so it prints exactly as the university issued it, with the
| revision in its header. A form with none in force prints as before, with
| the app's own layout (ruling P1): nobody is told anything is missing.
|
|   useLibraryVersion(code)   the version in force, null for none, undefined
|                             while it is being asked (kept for offline use
|                             like any record, per account). Given `pinned`,
|                             the version a submission was started on instead
|                             (review I1): a form started on v1 prints as v1
|                             after v2 is in force; a NULL pin (made before
|                             the library) prints with the app's own layout.
|   templateBytes(version)    its .docx: from this device's copy when there
|                             is one, else downloaded and kept
|   fillFromLibrary(...)      the filled .docx
|   logOutput(...)            tells the server a trainee made one (form_outputs),
|                             each entry with its own id, so a resend is one row
|   useOutputLogSender()      sends what was kept offline, at start and when
|                             the connection is back (StudentLayout)
|   holdTemplate / release    a form started offline keeps its version's file
|   requestServerPdf(...)     Task 8: the filled form as an exact PDF, made on
|   waitForServerPdf(...)     the server (Gotenberg): asked, waited for, and
|   serverPdfFile(id)         downloaded. null from requestServerPdf (no
|                             converter on the server, offline, refused): the
|                             app makes its own PDF, as before (ruling Q1).
|
| THE COPY ON THIS DEVICE. Template files are the same for everyone, so they
| sit in the Cache Storage the service worker keeps across app updates
| (form-templates-v1), each under a key naming the form, the version and the
| file's sha256. A copy is used only when its bytes still hash to the sha256
| in its key, so an old file is never served under a newer version's key. A
| form's older copies are removed when a newer one in force is kept, except
| a copy a form still being written on this device was started on, and the
| pinned version last filled for that form (holdTemplate).
|
*/

const HOLDS_KEY = "form-template-holds";
const PENDING_KEY = "form-outputs-pending";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export type LibraryVersion = {
  id: number;
  code: string;
  title: string;
  version: string;
  psu_revision: string | null;
  psu_revision_date: string | null;
  sha256: string;
  size_bytes: number | null;
  published_at: string;
};

const known = new Map<string, LibraryVersion | null>();
const asking = new Map<string, Promise<LibraryVersion | null>>();

/** Per account (review M9): after a sign-out and a sign-in as someone else, never the last one's answer. */
const knownKey = (role: OfflineRole, code: string, pinned?: number) => `${currentOwner(role) ?? "-"}:${code}:${pinned ?? "now"}`;

/**
 * The version in force of a form, or with `pinned` that version (if it has been in force
 * and is not purged); null for none, or when it cannot be asked now and nothing was kept.
 */
export function libraryVersion(code: string, role: OfflineRole = "student", pinned?: number): Promise<LibraryVersion | null> {
  const key = knownKey(role, code, pinned);
  const waiting = asking.get(key);
  if (waiting) return waiting;
  const query = pinned ? `?version=${pinned}` : "";
  const ask = savedFetch(role, `form-template:${code}${pinned ? `:${pinned}` : ""}`, `${API_URL}/api/templates/${encodeURIComponent(code)}/published${query}`, withRoleAuth(role))
    .then((response) => (response.ok ? response.json() : { version: null }))
    .then((body: { version?: LibraryVersion | null }) => {
      const version = body.version && typeof body.version.sha256 === "string" ? body.version : null;
      known.set(key, version);
      return version;
    })
    .catch(() => known.get(key) ?? null)
    .finally(() => asking.delete(key));
  asking.set(key, ask);
  return ask;
}

/**
 * The version to fill `code` with (undefined while asked; no code: null). `pinned`: the
 * version id the submission is pinned to, null when it has none (the app's own layout),
 * undefined when there is no submission yet (the version in force). Its file is fetched
 * to keep, so it prints offline later.
 */
export function useLibraryVersion(code: string | undefined, role: OfflineRole = "student", pinned?: number | null): LibraryVersion | null | undefined {
  const key = code && pinned !== null ? knownKey(role, code, pinned) : null;
  const [answer, setAnswer] = useState<{ key: string; version: LibraryVersion | null } | null>(null);
  useEffect(() => {
    if (!code || pinned === null) return;
    let live = true;
    const asked = knownKey(role, code, pinned);
    void libraryVersion(code, role, pinned).then((found) => {
      if (!live) return;
      setAnswer({ key: asked, version: found });
      if (!found) return;
      // Kept on this device now, while there is a connection. A pinned version is held
      // (one per form), so the version in force being kept does not remove it.
      if (pinned) holdTemplate(`pinned:${code}`, found);
      void templateBytes(found, role, { evict: !pinned }).catch(() => undefined);
    });
    return () => {
      live = false;
    };
  }, [code, role, pinned]);
  if (!key) return null;
  return answer?.key === key ? answer.version : known.get(key);
}

/** "14-Oct-2024", as the forms print their dates, from "2024-10-14". */
export function formDate(day: string | null): string {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return "";
  const [year, month, date] = day.split("-").map(Number);
  const name = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][month - 1];
  return `${String(date).padStart(2, "0")}-${name}-${year}`;
}

/* ---------- the file on this device ---------- */

const cacheKey = (version: LibraryVersion) =>
  `${location.origin}/__form-templates/${encodeURIComponent(version.code)}/${encodeURIComponent(version.version)}/${version.sha256}.docx`;

async function sha256Of(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const openCache = () => ("caches" in globalThis ? caches.open(TEMPLATE_CACHE).catch(() => null) : Promise.resolve(null));

function holds(): Record<string, string> {
  try {
    const value = JSON.parse(localStorage.getItem(HOLDS_KEY) || "{}") as unknown;
    return value && typeof value === "object" ? (value as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** A form being written on this device was started on `version`: its file stays until releaseTemplate. */
export function holdTemplate(holder: string, version: LibraryVersion): void {
  localStorage.setItem(HOLDS_KEY, JSON.stringify({ ...holds(), [holder]: cacheKey(version) }));
}

export function releaseTemplate(holder: string): void {
  const next = holds();
  if (!(holder in next)) return;
  delete next[holder];
  localStorage.setItem(HOLDS_KEY, JSON.stringify(next));
}

/** Removes a form's other copies, except those a form in progress was started on. */
async function evictOlder(cache: Cache, version: LibraryVersion, keep: string): Promise<void> {
  const held = new Set(Object.values(holds()));
  const prefix = `${location.origin}/__form-templates/${encodeURIComponent(version.code)}/`;
  for (const request of await cache.keys()) {
    if (request.url.startsWith(prefix) && request.url !== keep && !held.has(request.url)) await cache.delete(request);
  }
}

/**
 * The version's .docx, checked against its sha256: this device's copy, else downloaded and
 * kept. `evict` (the version in force): the form's other copies not held are removed.
 */
export async function templateBytes(version: LibraryVersion, role: OfflineRole = "student", { evict = true }: { evict?: boolean } = {}): Promise<Uint8Array> {
  const cache = await openCache();
  const key = cacheKey(version);
  const kept = await cache?.match(key);
  if (kept) {
    const bytes = new Uint8Array(await kept.arrayBuffer());
    if ((await sha256Of(bytes)) === version.sha256) return bytes;
    // Not the file its key names: never used, fetched again.
    await cache?.delete(key);
  }
  const response = await fetch(
    `${API_URL}/api/templates/${encodeURIComponent(version.code)}/versions/${encodeURIComponent(version.version)}/file`,
    withRoleAuth(role)
  );
  if (!response.ok) throw new Error("The form could not be downloaded. Try again when you are online.");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if ((await sha256Of(bytes)) !== version.sha256) throw new Error("The form downloaded is not the version in use. Reload the page and try again.");
  if (cache) {
    await cache.put(key, new Response(bytes as BodyInit, { headers: { "Content-Type": DOCX } }));
    if (evict) await evictOlder(cache, version, key);
  }
  return bytes;
}

/** The form filled with `data` from the version's own file. */
export async function fillFromLibrary(version: LibraryVersion, data: FillData, role: OfflineRole = "student", evict = true): Promise<Blob> {
  const [bytes, { fillTemplate }] = await Promise.all([templateBytes(version, role, { evict }), import("./formsCore")]);
  return new Blob([fillTemplate(bytes, data) as BlobPart], { type: DOCX });
}

/* ---------- what was made ---------- */

type PendingOutput = { id: string; code: string; version: string; format: "docx" | "pdf" };

/** Kept per trainee: another trainee signing in on this phone never sends them as theirs. */
const pendingKey = (owner: string) => `${PENDING_KEY}:${owner}`;

/** The entry's own id: the server records a resend of the same id once. */
function newId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function pending(owner: string): PendingOutput[] {
  try {
    const value = JSON.parse(localStorage.getItem(pendingKey(owner)) || "[]") as unknown;
    if (!Array.isArray(value)) return [];
    const items = (value as PendingOutput[]).slice(-50);
    if (items.every((item) => typeof item.id === "string")) return items;
    // Kept before entries had ids: given one now, and kept with it, so a resend is still one row.
    const named = items.map((item) => (typeof item.id === "string" ? item : { ...item, id: newId() }));
    localStorage.setItem(pendingKey(owner), JSON.stringify(named));
    return named;
  } catch {
    return [];
  }
}

/** "sent" (or refused for good: nothing to try again), or "later" (offline, signed out, too many at once). */
async function sendOutput(item: PendingOutput): Promise<"sent" | "later"> {
  try {
    const response = await fetch(
      `${API_URL}/api/templates/${encodeURIComponent(item.code)}/versions/${encodeURIComponent(item.version)}/outputs`,
      withRoleAuth("student", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ format: item.format, id: item.id }) })
    );
    if (response.ok) return "sent";
    return response.status >= 400 && response.status < 500 && response.status !== 401 && response.status !== 429 ? "sent" : "later";
  } catch {
    return "later";
  }
}

let flushing: Promise<void> | null = null;
let flushAgain = false;

/** Sends this trainee's kept entries; one run at a time (a call during a run makes it go once more). */
export function flushOutputs(): Promise<void> {
  if (flushing) {
    flushAgain = true;
    return flushing;
  }
  flushing = (async () => {
    do {
      flushAgain = false;
      await sendKept();
    } while (flushAgain);
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

async function sendKept(): Promise<void> {
  const owner = currentOwner("student");
  if (!owner) return;
  const sent = new Set<string>();
  for (const item of pending(owner)) {
    // Signed out, or someone else signed in, meanwhile: what is left stays with its trainee.
    if (currentOwner("student") !== owner) break;
    if ((await sendOutput(item)) === "later") break;
    sent.add(item.id);
  }
  if (sent.size === 0) return;
  // Read again: an entry added while these were sent stays.
  localStorage.setItem(pendingKey(owner), JSON.stringify(pending(owner).filter((item) => !sent.has(item.id))));
}

/** Tells the server a trainee made a form from the library (version and its file's sha256 are recorded there); kept and sent later when offline. */
export function logOutput(version: LibraryVersion, format: "docx" | "pdf"): Promise<void> {
  const owner = currentOwner("student");
  if (!owner) return Promise.resolve();
  const entry: PendingOutput = { id: newId(), code: version.code, version: version.version, format };
  localStorage.setItem(pendingKey(owner), JSON.stringify([...pending(owner), entry].slice(-50)));
  return flushOutputs();
}

/** Sends the entries kept on this phone at start and whenever the connection is back (the trainee's layout). */
export function useOutputLogSender(): void {
  useEffect(() => {
    const send = () => void flushOutputs();
    send();
    window.addEventListener("online", send);
    return () => window.removeEventListener("online", send);
  }, []);
}

/* ---------- the exact PDF, made on the server (Task 8) ---------- */

export type ServerRender = {
  id: number;
  version_id: number;
  status: "queued" | "rendering" | "retrying" | "done" | "failed";
  attempts: number;
  ready: boolean;
  message: string;
};

/**
 * Who asks for a PDF: the trainee for their own forms (the default), or a supervisor or
 * coordinator for a trainee they see (FM-AA-INT-13 only; the server checks both).
 */
export type PdfAsker = { role: "student" } | { role: "supervisor" | "coordinator"; studentId: string };
const TRAINEE: PdfAsker = { role: "student" };

/** Set once the server says it makes no PDFs (no converter yet): not asked again until reload. */
let serverPdfOff = false;

/**
 * Asks the server for the filled form as a PDF of the version's own file. null when the
 * app should make its own PDF instead: the server has no converter, the phone is offline,
 * or the request was refused. Never throws.
 */
export async function requestServerPdf(version: LibraryVersion, data: FillData, asker: PdfAsker = TRAINEE): Promise<ServerRender | null> {
  if (serverPdfOff) return null;
  try {
    const response = await fetch(
      `${API_URL}/api/forms/render`,
      withRoleAuth(asker.role, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: version.code, version_id: version.id, data, ...(asker.role === "student" ? {} : { student_id: asker.studentId }) }),
      })
    );
    if (response.status === 503) {
      const body = (await response.json().catch(() => ({}))) as { code?: string };
      if (body.code === "PDF_OFF") serverPdfOff = true;
      return null;
    }
    if (!response.ok) return null;
    const body = (await response.json()) as { render?: ServerRender };
    return body.render && typeof body.render.id === "number" ? body.render : null;
  } catch {
    return null;
  }
}

/** The render's state now; null when it cannot be asked (offline, signed out). */
async function renderNow(id: number, role: PdfAsker["role"]): Promise<ServerRender | null> {
  try {
    const response = await fetch(`${API_URL}/api/forms/render/${id}`, withRoleAuth(role));
    if (!response.ok) return null;
    return ((await response.json()) as { render: ServerRender }).render;
  } catch {
    return null;
  }
}

/**
 * Waits for a render to be done or failed, asking every `every` ms, for at most `within` ms.
 * Gives the last state seen (still waiting when time ran out), and `stopped` when it gave
 * up early: `signal` aborted (the page went), or `owner`, the trainee who asked (by
 * default whoever is signed in now), signed out or someone else signed in (review N1:
 * nothing of theirs reaches the next person). Callers that hand a wait on pass the owner
 * they started with (round 2, R2).
 */
export async function waitForServerPdf(
  render: ServerRender,
  within: number,
  { every = 1500, signal, role = "student", owner = currentOwner(role) }: { every?: number; signal?: AbortSignal; role?: PdfAsker["role"]; owner?: string | null } = {}
): Promise<{ render: ServerRender; stopped: boolean }> {
  const gone = () => Boolean(signal?.aborted) || currentOwner(role) !== owner;
  let last = render;
  const until = Date.now() + within;
  while (!last.ready && last.status !== "failed" && Date.now() < until) {
    await new Promise<void>((resolve) => {
      const timer = window.setTimeout(resolve, every);
      signal?.addEventListener("abort", () => (window.clearTimeout(timer), resolve()), { once: true });
    });
    if (gone()) return { render: last, stopped: true };
    last = (await renderNow(render.id, role)) ?? last;
  }
  return { render: last, stopped: gone() };
}

/** The PDF of a render that is done. */
export async function serverPdfFile(id: number, role: PdfAsker["role"] = "student"): Promise<Blob> {
  const response = await fetch(`${API_URL}/api/forms/render/${id}/file`, withRoleAuth(role));
  if (!response.ok) throw new Error("The PDF could not be downloaded. Try again.");
  return new Blob([await response.arrayBuffer()], { type: "application/pdf" });
}
