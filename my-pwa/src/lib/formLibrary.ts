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
|                             like any record, per account)
|   templateBytes(version)    its .docx: from this device's copy when there
|                             is one, else downloaded and kept
|   fillFromLibrary(...)      the filled .docx
|   logOutput(...)            tells the server a trainee made one (form_outputs)
|   holdTemplate / release    a form started offline keeps its version's file
|
| THE COPY ON THIS DEVICE. Template files are the same for everyone, so they
| sit in the Cache Storage the service worker keeps across app updates
| (form-templates-v1), each under a key naming the form, the version and the
| file's sha256. A copy is used only when its bytes still hash to the sha256
| in its key, so an old file is never served under a newer version's key. A
| form's older copies are removed when a newer one is kept, except a copy a
| form still being written on this device was started on (holdTemplate).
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

/** The version in force of a form, or null (none, or it cannot be asked now and nothing was kept). */
export function libraryVersion(code: string, role: OfflineRole = "student"): Promise<LibraryVersion | null> {
  const key = `${role}:${code}`;
  const waiting = asking.get(key);
  if (waiting) return waiting;
  const ask = savedFetch(role, `form-template:${code}`, `${API_URL}/api/templates/${encodeURIComponent(code)}/published`, withRoleAuth(role))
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

/** The version in force of `code` (undefined while asked; no code: null). Its file is fetched to keep, so it prints offline later. */
export function useLibraryVersion(code: string | undefined, role: OfflineRole = "student"): LibraryVersion | null | undefined {
  const [version, setVersion] = useState<LibraryVersion | null | undefined>(() => (code ? known.get(`${role}:${code}`) : null));
  useEffect(() => {
    if (!code) return;
    let live = true;
    void libraryVersion(code, role).then((found) => {
      if (!live) return;
      setVersion(found);
      // Kept on this device now, while there is a connection.
      if (found) void templateBytes(found, role).catch(() => undefined);
    });
    return () => {
      live = false;
    };
  }, [code, role]);
  return code ? version : null;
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

/** The version's .docx, checked against its sha256: this device's copy, else downloaded and kept. */
export async function templateBytes(version: LibraryVersion, role: OfflineRole = "student"): Promise<Uint8Array> {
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
    await evictOlder(cache, version, key);
  }
  return bytes;
}

/** The form filled with `data` from the version's own file. */
export async function fillFromLibrary(version: LibraryVersion, data: FillData, role: OfflineRole = "student"): Promise<Blob> {
  const [bytes, { fillTemplate }] = await Promise.all([templateBytes(version, role), import("./formsCore")]);
  return new Blob([fillTemplate(bytes, data) as BlobPart], { type: DOCX });
}

/* ---------- what was made ---------- */

type PendingOutput = { code: string; version: string; format: "docx" | "pdf" };

/** Kept per trainee: another trainee signing in on this phone never sends them as theirs. */
const pendingKey = (owner: string) => `${PENDING_KEY}:${owner}`;

function pending(owner: string): PendingOutput[] {
  try {
    const value = JSON.parse(localStorage.getItem(pendingKey(owner)) || "[]") as unknown;
    return Array.isArray(value) ? (value as PendingOutput[]).slice(-50) : [];
  } catch {
    return [];
  }
}

async function sendOutput(item: PendingOutput): Promise<boolean> {
  try {
    const response = await fetch(
      `${API_URL}/api/templates/${encodeURIComponent(item.code)}/versions/${encodeURIComponent(item.version)}/outputs`,
      withRoleAuth("student", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ format: item.format }) })
    );
    // Refused for good (a version no longer known): nothing to try again.
    return response.ok || (response.status >= 400 && response.status < 500 && response.status !== 401);
  } catch {
    return false;
  }
}

/** Tells the server a trainee made a form from the library (version and its file's sha256 are recorded there); kept and sent later when offline. */
export async function logOutput(version: LibraryVersion, format: "docx" | "pdf"): Promise<void> {
  const owner = currentOwner("student");
  if (!owner) return;
  const queue = [...pending(owner), { code: version.code, version: version.version, format }];
  const left: PendingOutput[] = [];
  for (const item of queue) if (!(await sendOutput(item))) left.push(item);
  // Signed out, or someone else signed in, meanwhile: what is left stays with its trainee.
  localStorage.setItem(pendingKey(owner), JSON.stringify(left));
}
