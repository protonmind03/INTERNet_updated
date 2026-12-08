import { useEffect, useRef, useState, type RefObject } from "react";
import Icon from "../../../components/Icon";
import { Button } from "../../../components/ui";
import { currentOwner } from "../../../lib/offlineStore";
import { toast } from "../../../lib/toast";
import {
  fillFromLibrary,
  logOutput,
  requestServerPdf,
  serverPdfFile,
  useLibraryVersion,
  waitForServerPdf,
  type LibraryVersion,
  type ServerRender,
} from "../../../lib/formLibrary";
import type { FillData } from "../../../lib/formsCore";
import FormSheet from "./FormSheet";
import type { Block, DocMeta } from "./formModel";
import { libraryMeta } from "./libraryData";

/*
|--------------------------------------------------------------------------
| PRINT, AND SAVE AS PDF OR WORD, FOR ANY UNIVERSITY FORM (November 2026)
|--------------------------------------------------------------------------
|
| Two buttons wherever a form is: Print sends the form alone to the
| printer, on A4 (no browser lines, no app around it); Save opens a choice
| of a PDF (real text) or a Word file (to edit). Given `sheet`, the form
| already on the page is used; without it, the form is laid out out of
| sight here, so a page can offer the buttons without showing the sheet.
|
| FROM THE LIBRARY (Plan A, Task 7). Given `library` (the answers, named as
| the official files name their blanks), a form whose template has a version
| in force is saved as Word from that version's own file, filled in on this
| device (lib/formLibrary.ts), and the sheet's header shows that version's
| revision. With none in force, everything is as before (ruling P1).
| `pinned`: the version the submission was started on (its
| template_version_id), so a form started on v1 is filled, shown and logged
| as v1 after v2 is in force; null (made before the library) is the app's own
| layout. If the official file cannot be filled (not on the phone and no
| connection, a bad download), the Word file is made with the app's own
| layout instead, and nothing is logged (review M2).
|
| EXACT PDFs (Plan A, Task 8). With a version to fill from, PDF asks the
| server to make it from that same official file (Gotenberg), shows "The PDF
| is being made" and downloads it when done. If it is not done within 20 s,
| or could not be made, the Word file is saved at once and the PDF follows
| when it is ready (this page asks for it for up to 3 minutes). When the
| server makes no PDFs (no converter yet, ruling Q1), the phone is offline,
| or the form has no version (or a NULL pin), PDF is the app's own, as
| before (formPdf.ts), with no message.
|
*/

/** Asked for this long before the Word file is saved and the PDF left to follow. */
const PDF_WAIT_MS = 20_000;
/** How long a PDF left to follow is still waited for. */
const PDF_FOLLOW_MS = 180_000;

/**
 * A PDF left to follow: downloaded when it is ready, with one calm message either way. It
 * outlives the page (the PDF follows), but stops without a word when `owner`, the trainee
 * who asked, signs out or someone else signs in (review N1, round 2 R2).
 */
async function followPdf(render: ServerRender, name: string, owner: string | null): Promise<void> {
  const { render: last, stopped } = await waitForServerPdf(render, PDF_FOLLOW_MS, { every: 5000, owner });
  if (stopped) return;
  if (last.ready) {
    try {
      (await import("./formOutput")).downloadBlob(await serverPdfFile(last.id), name);
      toast.success("Your PDF is ready. It is saved in your downloads.");
      return;
    } catch {
      // As if it were not made: the Word file is already saved.
    }
  }
  toast.info(last.status === "failed" || last.ready ? "The PDF could not be made just now. Your Word file is already saved." : "The PDF is not ready yet. Choose Save, then PDF, again later.");
}

export default function FormButtons({
  meta,
  blocks,
  fileName,
  sheet,
  campus,
  disabled = false,
  size = "md",
  printLabel = "Print",
  library,
  pinned,
}: {
  meta: DocMeta;
  blocks: Block[];
  fileName: string;
  sheet?: RefObject<HTMLElement | null>;
  campus?: string;
  disabled?: boolean;
  size?: "sm" | "md";
  printLabel?: string;
  /** The answers for the official file; without it the form is never filled from the library. */
  library?: FillData;
  /** The submission's template_version_id: null for none (the app's own layout); left out when there is no submission (the version in force). */
  pinned?: number | null;
}) {
  const version = useLibraryVersion(library ? meta.code?.code : undefined, "student", pinned);
  const shown = libraryMeta(meta, version);
  const own = useRef<HTMLElement>(null);
  const [saving, setSaving] = useState(false);
  const [making, setMaking] = useState(false);
  // Aborted when this form's buttons leave the page (review N1).
  const leaving = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    leaving.current = controller;
    return () => controller.abort();
  }, []);
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  // The Save menu closes on a click elsewhere or Escape.
  useEffect(() => {
    if (!menu) return;
    const close = (event: MouseEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !menuRef.current?.contains(event.target as Node)) setMenu(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [menu]);

  // Without a sheet on the page, the form is laid out only while it prints or saves.
  const [laidOut, setLaidOut] = useState(false);
  const sheetNow = async (): Promise<HTMLElement | null> => {
    if (sheet) return sheet.current;
    setLaidOut(true);
    for (let tries = 0; tries < 20 && !own.current; tries += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
    // The seal's picture, before the form is copied or drawn.
    const seal = own.current?.querySelector("img");
    if (seal && !seal.complete) await new Promise((resolve) => ((seal.onload = resolve), (seal.onerror = resolve), window.setTimeout(resolve, 1500)));
    return own.current;
  };

  const print = async () => {
    const node = await sheetNow();
    if (!node) return;
    const { printSheet } = await import("./formOutput");
    await printSheet(node, fileName);
    if (!sheet) setLaidOut(false);
  };

  /**
   * The PDF made on the server from the official file. true: handled (the PDF saved, or
   * the Word file saved and the PDF to follow); false: the app makes its own PDF.
   */
  const saveServerPdf = async (found: LibraryVersion, answers: FillData): Promise<boolean> => {
    // The trainee who asked: the PDF is theirs only (round 2, R2).
    const owner = currentOwner("student");
    const render = await requestServerPdf(found, answers);
    if (!render) return false;
    setMaking(true);
    const { downloadBlob } = await import("./formOutput");
    const { render: now, stopped } = await waitForServerPdf(render, PDF_WAIT_MS, { signal: leaving.current?.signal, owner });
    if (stopped) {
      // The page went: no Word file saved on whatever page is open now. The PDF still
      // follows only while the same trainee is signed in; signed out (or someone else
      // signed in), nothing more happens.
      if (owner && currentOwner("student") === owner && !now.ready && now.status !== "failed") void followPdf(now, `${fileName}.pdf`, owner);
      return true;
    }
    let downloaded = false;
    if (now.ready) {
      try {
        downloadBlob(await serverPdfFile(now.id), `${fileName}.pdf`);
        downloaded = true;
      } catch {
        // Made but not downloadable (review N2): the Word file instead, below.
      }
      if (downloaded) {
        toast.success("Saved as a PDF in your downloads.");
        return true;
      }
    }
    // Not ready yet, failed, or not downloadable: the Word file of the same official file now.
    try {
      downloadBlob(await fillFromLibrary(found, answers, "student", pinned === undefined), `${fileName}.docx`);
      void logOutput(found, "docx");
    } catch {
      return false;
    }
    if (now.status === "failed" || now.ready) {
      toast.info("The PDF could not be made just now. Your Word file is saved in your downloads.");
    } else {
      toast.info("The PDF will follow. Your Word file is saved in your downloads now.");
      void followPdf(now, `${fileName}.pdf`, owner);
    }
    return true;
  };

  const save = async (kind: "pdf" | "docx") => {
    setMenu(false);
    setSaving(true);
    try {
      let ownLayout = false;
      if (kind === "pdf" && library && version && (await saveServerPdf(version, library))) return;
      if (kind === "docx" && library && version) {
        try {
          // The university's own file, filled here (it works offline from the kept copy).
          const filled = await fillFromLibrary(version, library, "student", pinned === undefined);
          (await import("./formOutput")).downloadBlob(filled, `${fileName}.docx`);
          void logOutput(version, "docx");
          toast.success("Saved as a Word file in your downloads.");
          return;
        } catch {
          // Not on this phone and no connection, or a bad download: the app's own layout instead.
          ownLayout = true;
        }
      }
      const node = await sheetNow();
      if (!node) return;
      if (kind === "pdf") await (await import("./formPdf")).saveFormPdf(shown, blocks, node, fileName, campus);
      else await (await import("./formOutput")).saveFormDocx(shown, blocks, node, fileName, campus);
      toast.success(
        kind === "pdf" ? "Saved as a PDF in your downloads." : ownLayout ? "Saved as a Word file in your downloads, in the app's own layout." : "Saved as a Word file in your downloads."
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The file could not be made.");
    } finally {
      setSaving(false);
      setMaking(false);
      if (!sheet) setLaidOut(false);
    }
  };

  return (
    <div className="flex flex-wrap gap-2">
      <Button size={size} icon="printer" onClick={() => void print()} disabled={disabled}>
        {printLabel}
      </Button>
      <div ref={menuRef} className="relative">
        <Button size={size} variant="secondary" icon="download" busy={saving} busyLabel={making ? "Making the PDF" : "Saving"} onClick={() => setMenu((open) => !open)} disabled={disabled} aria-haspopup="menu" aria-expanded={menu}>
          Save
          <Icon name="chevron-down" size={15} />
        </Button>
        {menu && (
          <div role="menu" aria-label="Save as" className="absolute right-0 z-30 mt-1.5 w-64 overflow-hidden rounded-xl bg-white py-1 text-left shadow-raised ring-1 ring-(--role-hairline) sm:left-0 sm:right-auto">
            <button type="button" role="menuitem" onClick={() => void save("pdf")} className="flex w-full items-start gap-2.5 px-3 py-2.5 text-left hover:bg-psu-50">
              <Icon name="document" size={18} className="mt-0.5 text-psu-700" />
              <span>
                <span className="block text-[14px] font-bold text-slate-900">PDF (.pdf)</span>
                <span className="block text-[12px] text-slate-600">Ready to print or send, as it looks here</span>
              </span>
            </button>
            <button type="button" role="menuitem" onClick={() => void save("docx")} className="flex w-full items-start gap-2.5 px-3 py-2.5 text-left hover:bg-psu-50">
              <Icon name="edit" size={18} className="mt-0.5 text-psu-700" />
              <span>
                <span className="block text-[14px] font-bold text-slate-900">Word (.docx)</span>
                <span className="block text-[12px] text-slate-600">To edit any part before printing</span>
              </span>
            </button>
          </div>
        )}
      </div>
      {/* Said once, plainly, while the server makes the PDF (no blinking, no countdown). */}
      <p role="status" className={making ? "basis-full text-[13px] text-slate-600" : "sr-only"}>
        {making ? "The PDF is being made. This takes a few seconds." : ""}
      </p>
      {!sheet && laidOut && (
        // The form, laid out at A4 out of sight, for Print and Save to use.
        <div aria-hidden="true" className="pointer-events-none fixed top-0 -left-[10000px] w-[210mm] print:hidden" inert>
          <FormSheet ref={own} meta={shown} blocks={blocks} campus={campus} />
        </div>
      )}
    </div>
  );
}

/** The form on a grey desk, at A4, scrolling sideways on a narrow screen. */
export function FormPreview({
  meta,
  blocks,
  sheet,
  campus,
  label = "Preview of the form",
  library = false,
  pinned,
}: {
  meta: DocMeta;
  blocks: Block[];
  sheet: RefObject<HTMLElement | null>;
  campus?: string;
  label?: string;
  /** Shows the revision of the version in force in the header (as FormButtons with `library` saves it). */
  library?: boolean;
  /** As FormButtons' `pinned`. */
  pinned?: number | null;
}) {
  const shown = libraryMeta(meta, useLibraryVersion(library ? meta.code?.code : undefined, "student", pinned));
  return (
    <div tabIndex={0} role="region" aria-label={label} className="psu-preview overflow-x-auto rounded-2xl bg-slate-200/70 p-3 ring-1 ring-inset ring-(--role-hairline) sm:p-5">
      <div className="mx-auto w-[210mm] max-w-none shadow-raised">
        <FormSheet ref={sheet} meta={shown} blocks={blocks} campus={campus} />
      </div>
    </div>
  );
}
