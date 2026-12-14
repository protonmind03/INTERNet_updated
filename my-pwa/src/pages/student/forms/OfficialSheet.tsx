import { useEffect, useRef, useState } from "react";
import Icon from "../../../components/Icon";
import { Button } from "../../../components/ui";
import { drawPages, type OfficialState } from "./officialPdf";

/**
 * The official form (officialPdf.ts) on a grey desk: its pages as the university's own file
 * prints them, filled with the trainee's answers. The pages last drawn stay while new ones
 * are made, so typing never makes the form flash; a note says when they are not current.
 */
export default function OfficialSheet({ state, retry, label = "Preview of the form" }: { state: OfficialState; retry: () => void; label?: string }) {
  const holder = useRef<HTMLDivElement>(null);
  const [drawn, setDrawn] = useState(false);
  const [unreadable, setUnreadable] = useState(false);
  const pdf = "pdf" in state ? state.pdf : undefined;

  useEffect(() => {
    if (!pdf) return;
    let gone = false;
    // Sharp on this screen: device pixels to the CSS pixel, 96 CSS pixels to the inch.
    const scale = (96 / 72) * Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    drawPages(pdf, scale)
      .then((pages) => {
        if (gone || !holder.current) return;
        const nodes = pages.map(({ canvas, widthPt }, index) => {
          canvas.className = "block h-auto w-full bg-white shadow-raised";
          canvas.style.maxWidth = `${Math.round((widthPt * 96) / 72)}px`;
          canvas.setAttribute("role", "img");
          canvas.setAttribute("aria-label", pages.length > 1 ? `Page ${index + 1} of ${pages.length}` : "The form");
          return canvas;
        });
        // Swapped in one go: the old pages stay until the new ones are ready.
        holder.current.replaceChildren(...nodes);
        setDrawn(true);
        setUnreadable(false);
      })
      .catch(() => !gone && setUnreadable(true));
    return () => {
      gone = true;
    };
  }, [pdf]);

  const note =
    state.status === "offline"
      ? pdf
        ? "You are offline. This is the form as it was last made; it updates once you are back online."
        : "You are offline. The official form shows here once you are back online. Your answers are kept."
      : state.status === "failed" || unreadable
        ? pdf && !unreadable
          ? "The form could not be updated just now. This is the form as it was last made."
          : "The form could not be made just now."
        : null;

  return (
    <div role="region" aria-label={label} aria-busy={state.status === "making" || state.status === "waiting"} className="psu-preview rounded-2xl bg-slate-200/70 p-3 ring-1 ring-inset ring-(--role-hairline) sm:p-5">
      {note && (
        <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl bg-white px-3 py-2.5 text-[13px] text-slate-700 ring-1 ring-inset ring-(--role-hairline)">
          <Icon name={state.status === "offline" ? "info" : "alert"} size={16} className="shrink-0 text-psu-700" />
          <span className="min-w-0 flex-1">{note}</span>
          {state.status === "failed" && (
            <Button size="sm" variant="secondary" onClick={retry}>
              Try again
            </Button>
          )}
        </div>
      )}
      <p role="status" className="sr-only">
        {state.status === "making" ? (drawn ? "Updating the form." : "Making the form.") : state.status === "ready" ? "The form is up to date." : ""}
      </p>
      {!drawn && (state.status === "waiting" || state.status === "making") && (
        // A blank sheet the size of the form while the first copy is made: no spinner, no flashing.
        <div className="mx-auto grid aspect-[210/297] w-full max-w-[794px] place-items-center bg-white text-center text-[13px] text-slate-500 shadow-raised">
          <span className="px-6">Making the form from the university's own file…</span>
        </div>
      )}
      <div ref={holder} className={`mx-auto flex max-w-[794px] flex-col items-center gap-4 ${drawn ? "" : "hidden"}`} />
    </div>
  );
}
