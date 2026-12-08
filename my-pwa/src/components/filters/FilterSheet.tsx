import { useEffect, useId, useRef, type ReactNode } from "react";
import Icon from "../Icon";

/*
|--------------------------------------------------------------------------
| MOBILE FILTER BOTTOM SHEET (Plan C Task 6)
|--------------------------------------------------------------------------
|
| Accessible bottom sheet for phones (< 768px):
|  - role="dialog" aria-modal="true" aria-labelledby
|  - Escape closes and returns focus to the trigger button
|  - Tab cycles inside the sheet (keyboard-only operable)
|  - All buttons meet >= 44px touch targets (min-h-11)
|
*/

export default function FilterSheet({
  open,
  title = "Filter records",
  activeCount = 0,
  onClose,
  onClearAll,
  onApply,
  children,
}: {
  open: boolean;
  title?: string;
  activeCount?: number;
  onClose: () => void;
  onClearAll: () => void;
  onApply: () => void;
  children: ReactNode;
}) {
  const titleId = useId();
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusFirst = () => {
      const el = sheetRef.current?.querySelector<HTMLElement>(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
      );
      el?.focus();
    };
    const frame = requestAnimationFrame(focusFirst);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === "Tab" && sheetRef.current) {
        const focusables = Array.from(
          sheetRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown);
      previousFocusRef.current?.focus();
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/50 sm:items-center" role="presentation">
      <button
        type="button"
        aria-label="Close filters"
        tabIndex={-1}
        onClick={onClose}
        className="fixed inset-0 cursor-default"
      />
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="relative z-10 flex max-h-[85vh] w-full max-w-lg flex-col rounded-t-2xl bg-white shadow-2xl sm:rounded-2xl"
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
          <h2 id={titleId} className="text-base font-semibold text-slate-900">
            {title}
            {activeCount > 0 && (
              <span className="ml-2 inline-flex rounded-full bg-psu-100 px-2 py-0.5 text-xs font-semibold text-psu-800">
                {activeCount} active
              </span>
            )}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close filter sheet"
            className="inline-flex h-11 w-11 items-center justify-center rounded-xl text-slate-600 hover:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-psu-600"
          >
            <Icon name="close" size={20} />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4">{children}</div>

        <div className="flex items-center justify-between gap-3 border-t border-slate-200 bg-slate-50 px-4 py-3">
          <button
            type="button"
            onClick={onClearAll}
            disabled={activeCount === 0}
            className="min-h-11 rounded-xl px-4 text-sm font-semibold text-slate-700 hover:bg-slate-200/70 disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-psu-600"
          >
            Clear all
          </button>
          <button
            type="button"
            onClick={onApply}
            className="min-h-11 flex-1 rounded-xl bg-psu-700 px-5 text-sm font-semibold text-white hover:bg-psu-800 focus:outline-none focus:ring-2 focus:ring-psu-600 focus:ring-offset-2"
          >
            Apply filters
          </button>
        </div>
      </div>
    </div>
  );
}
