import { API_URL, withCoordinatorAuth, withRoleAuth } from "../../lib/api";
import { withWorkingToast } from "../../lib/toast";
import { phToday } from "../../lib/phTime";

type RequestOptions = { method?: string; body?: unknown; signal?: AbortSignal };

/** The staff who share some coordinator pages' parts: the Director edits the shared records with them. */
export type StaffRole = "coordinator" | "director";
export type StaffRequest = <T = Record<string, unknown>>(path: string, options?: RequestOptions) => Promise<T>;

/**
 * Calls a coordinator endpoint and returns its JSON. A failed request
 * throws an Error carrying the server's message, so pages can show it.
 */
export async function coordinatorRequest<T = Record<string, unknown>>(path: string, options: RequestOptions = {}): Promise<T> {
  return staffCall<T>("coordinator", path, options);
}

const directorRequest: StaffRequest = (path, options = {}) => staffCall("director", path, options);

/** The same call made with the role's session (the Director: the shared records, requirements and the FM-13 form). One function per role, so it is safe in a hook's dependencies. */
export function staffRequest(role: StaffRole): StaffRequest {
  return role === "coordinator" ? coordinatorRequest : directorRequest;
}

async function staffCall<T>(role: StaffRole, path: string, options: RequestOptions): Promise<T> {
  const response = await fetch(
    `${API_URL}${path}`,
    withRoleAuth(role, {
      method: options.method || "GET",
      signal: options.signal,
      ...(options.body !== undefined
        ? {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(options.body),
          }
        : {}),
    })
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const failure: Error & { code?: string } = new Error(
      typeof data.message === "string" && data.message
        ? data.message
        : "The request could not be completed."
    );
    if (typeof data.code === "string") failure.code = data.code;
    throw failure;
  }
  return data as T;
}

/** True when a decision was refused because someone else changed the record first (409 STALE). */
export function changedByOthers(error: unknown): boolean {
  return error instanceof Error && (error as Error & { code?: string }).code === "STALE";
}

/** Downloads a submitted document through the coordinator's session. */
/**
 * Downloads the documents the filters leave as one ZIP. `query` is the
 * filter bar's choices with, optionally, a status and a requirement. The
 * server refuses a set that is empty or over its cap, and says why.
 */
export async function downloadDocumentsZip(query: string): Promise<void> {
  const response = await withWorkingToast("Building the ZIP…", () =>
    fetch(`${API_URL}/api/coordinator/documents/zip${query ? `?${query}` : ""}`, withCoordinatorAuth())
  );
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.message || "The ZIP could not be built.");
  }
  const objectUrl = URL.createObjectURL(await response.blob());
  const link = window.document.createElement("a");
  link.href = objectUrl;
  // Named here: the browser cannot read the server's file name across origins.
  link.download = `internet-documents-${phToday()}.zip`;
  window.document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}

export async function downloadSubmittedDocument(id: number, filename: string): Promise<void> {
  const response = await withWorkingToast("Preparing the file…", () =>
    fetch(`${API_URL}/api/documents/${id}/file`, withCoordinatorAuth())
  );
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.message || "The document could not be downloaded.");
  }
  const objectUrl = URL.createObjectURL(await response.blob());
  const link = window.document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  window.document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}
