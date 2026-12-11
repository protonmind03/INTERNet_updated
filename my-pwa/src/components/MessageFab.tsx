import { useEffect, useState } from "react";
import { useReportedHeight } from "../lib/layers";
import type { SessionRole } from "../lib/session";
import Icon from "./Icon";
import NewMessageModal, { type ComposerMode } from "./NewMessageModal";

/*
|--------------------------------------------------------------------------
| MESSAGING FLOATING ACTION BAR (FAB)
|--------------------------------------------------------------------------
|
| Pinned above the mobile RoleDock (--inb-bottom-bar) and bottom-right on
| desktop, using --z-fab and publishing its height to --inb-fab so toasts
| and cards stack cleanly above it. Hides automatically when a mobile soft
| keyboard is open.
|
*/

function useKeyboardOpen(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const check = () => setOpen(window.innerHeight - vv.height > 150);
    check();
    vv.addEventListener("resize", check);
    return () => vv.removeEventListener("resize", check);
  }, []);
  return open;
}

export default function MessageFab({ role }: { role: SessionRole }) {
  const [modalMode, setModalMode] = useState<ComposerMode | null>(null);
  const keyboardOpen = useKeyboardOpen();
  const fabRef = useReportedHeight<HTMLDivElement>("--inb-fab", 12);

  if (role === "admin") return null;
  const canGroup = role !== "student";

  return (
    <>
      {!keyboardOpen && (
        <div
          ref={fabRef}
          style={{ bottom: "calc(var(--inb-bottom-bar, 0px) + 1rem)" }}
          className="fixed right-4 z-(--z-fab) flex items-center gap-1.5 rounded-full bg-psu-700 p-1.5 text-white shadow-2xl ring-1 ring-psu-900/15 sm:right-6"
          role="toolbar"
          aria-label="Message actions"
        >
          <button
            type="button"
            onClick={() => setModalMode("individual")}
            className="inline-flex min-h-11 items-center gap-2 rounded-full bg-psu-700 px-4 py-2 text-[14px] font-bold text-white transition-colors hover:bg-psu-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gold-300"
          >
            <Icon name="edit" size={17} />
            <span>New message</span>
          </button>
          {canGroup && (
            <button
              type="button"
              onClick={() => setModalMode("group")}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-gold-300 px-3.5 py-2 text-[13.5px] font-bold text-psu-950 transition-colors hover:bg-gold-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
              title="Filter and message a group"
            >
              <Icon name="users" size={16} />
              <span>Group</span>
            </button>
          )}
        </div>
      )}

      {modalMode && (
        <NewMessageModal
          role={role}
          initialMode={modalMode}
          onClose={() => setModalMode(null)}
        />
      )}
    </>
  );
}
