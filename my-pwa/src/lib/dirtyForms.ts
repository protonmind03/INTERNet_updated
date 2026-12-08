import { useEffect } from "react";

/*
|--------------------------------------------------------------------------
| DIRTY FORM REGISTRY (Plan E Task 3)
|--------------------------------------------------------------------------
|
| Tracks forms with unsaved typed text so the service worker update prompt
| NEVER interrupts a trainee mid-journal or while the offline queue has
| unsent items.
|
*/

const dirtyIds = new Set<string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function markDirty(formId: string): void {
  if (!formId || dirtyIds.has(formId)) return;
  dirtyIds.add(formId);
  notify();
}

export function markClean(formId: string): void {
  if (!dirtyIds.delete(formId)) return;
  notify();
}

export function anyDirty(): boolean {
  return dirtyIds.size > 0;
}

export function onDirtyChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** React hook that keeps `formId` marked dirty while `isDirty` is true and cleans up on unmount. */
export function useDirtyForm(formId: string, isDirty: boolean): void {
  useEffect(() => {
    if (isDirty) markDirty(formId);
    else markClean(formId);
    return () => markClean(formId);
  }, [formId, isDirty]);
}
