import { useEffect, useRef, useState, type RefObject } from "react";
import { Button } from "../../../components/ui";
import { currentOwner } from "../../../lib/offlineStore";
import { toast } from "../../../lib/toast";
import { requestServerPdf, serverPdfFile, useLibraryVersion, waitForServerPdf, type LibraryVersion, type PdfAsker, type ServerRender } from "../../../lib/formLibrary";
import type { FillData } from "../../../lib/formsCore";
import FormSheet from "./FormSheet";
import OfficialSheet from "./OfficialSheet";
import type { Block, DocMeta } from "./formModel";
import { libraryMeta } from "./libraryData";
import type { OfficialState } from "./officialPdf";

/*
|--------------------------------------------------------------------------
| PRINT AND SAVE FOR ANY UNIVERSITY FORM (December 2026)
|--------------------------------------------------------------------------
|
| Two buttons wherever a form is: Print and Save PDF. There is no Word file:
| the forms may not be altered by the student (user, 2026-12-14).
|
| THE OFFICIAL FILE. Given `library` (the answers, named as the official
| files name their blanks), a form whose template has a version in force is
| the university's own file filled on the server as a PDF (officialPdf.ts):
| Print prints that PDF's pages edge to edge, Save downloads it. A page that
| shows the form passes its `official` PDF; elsewhere it is asked for on the
| click. Offline, or when the server cannot make it, the trainee is told so;
| a look-alike is never printed instead.
| `pinned`: the version the submission was started on (its
| template_version_id), so a form started on v1 prints as v1 after v2 is in
| force; null (made before the library) is the app's own layout.
|
| NO VERSION IN FORCE (ruling P1): the app's own layout, as before: Print
| sends the sheet alone to the printer on A4, Save makes its PDF (formPdf.ts).
|
*/

/** Asked for this long on a click before the trainee is told to try again. */
const PDF_WAIT_MS = 30_000;

/** The official PDF now: from the page's own copy when it is current, else made for these answers. */
async function officialNow(
  version: LibraryVersion,
  answers: FillData,
  official: OfficialState | undefined,
  signal: AbortSignal | undefined,
  asker: PdfAsker
): Promise<Blob | "offline" | "failed" | "gone"> {
  if (official?.status === "ready") return official.pdf;
  if (!navigator.onLine) return "offline";
  const owner = currentOwner(asker.role);
  const render: ServerRender | null = await requestServerPdf(version, answers, asker);
  if (!render) return navigator.onLine ? "failed" : "offline";
  const { render: done, stopped } = await waitForServerPdf(render, PDF_WAIT_MS, { signal, role: asker.role, owner });
  if (stopped) return "gone";
  if (!done.ready) return "failed";
  try {
    return await serverPdfFile(done.id, asker.role);
  } catch {
    return navigator.onLine ? "failed" : "offline";
  }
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
  official,
  asker = { role: "student" },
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
  /** The official PDF the page already shows (useOfficialPdf), used when it is current. */
  official?: OfficialState;
  /** Who asks the server for the PDF: the trainee (default), or staff for a trainee they see (FM-AA-INT-13). */
  asker?: PdfAsker;
}) {
  const version = useLibraryVersion(library ? meta.code?.code : undefined, asker.role, pinned);
  const shown = libraryMeta(meta, version);
  const own = useRef<HTMLElement>(null);
  const [busy, setBusy] = useState<"print" | "save" | null>(null);
  // Aborted when this form's buttons leave the page.
  const leaving = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    leaving.current = controller;
    return () => controller.abort();
  }, []);

  // Without a sheet on the page, the app's own layout is laid out only while it prints or saves.
  const [laidOut, setLaidOut] = useState(false);
  const sheetNow = async (): Promise<HTMLElement | null> => {
    if (sheet?.current) return sheet.current;
    setLaidOut(true);
    for (let tries = 0; tries < 20 && !own.current; tries += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
    // The seal's picture, before the form is copied or drawn.
    const seal = own.current?.querySelector("img");
    if (seal && !seal.complete) await new Promise((resolve) => ((seal.onload = resolve), (seal.onerror = resolve), window.setTimeout(resolve, 1500)));
    return own.current;
  };

  const run = async (kind: "print" | "save") => {
    setBusy(kind);
    try {
      if (library && version) {
        const pdf = await officialNow(version, library, official, leaving.current?.signal, asker);
        if (pdf === "gone") return;
        if (pdf === "offline") {
          toast.info("You are offline. Connect to the internet to print or save the official form.");
          return;
        }
        if (pdf === "failed") {
          toast.error("The form could not be made just now. Try again in a moment.");
          return;
        }
        if (kind === "print") await (await import("./officialPdf")).printPdf(pdf);
        else {
          (await import("./formOutput")).downloadBlob(pdf, `${fileName}.pdf`);
          toast.success("Saved as a PDF in your downloads.");
        }
        return;
      }
      // No version in force: the app's own layout.
      const node = await sheetNow();
      if (!node) return;
      if (kind === "print") await (await import("./formOutput")).printSheet(node, fileName);
      else {
        await (await import("./formPdf")).saveFormPdf(shown, blocks, node, fileName, campus);
        toast.success("Saved as a PDF in your downloads.");
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The file could not be made.");
    } finally {
      setBusy(null);
      setLaidOut(false);
    }
  };

  // While the version in force is still being asked, the buttons wait for it.
  const asking = Boolean(library) && version === undefined;
  return (
    <div className="flex flex-wrap gap-2">
      <Button size={size} icon="printer" busy={busy === "print"} busyLabel="Getting the form ready" onClick={() => void run("print")} disabled={disabled || asking || busy !== null}>
        {printLabel}
      </Button>
      <Button size={size} variant="secondary" icon="download" busy={busy === "save"} busyLabel="Saving" onClick={() => void run("save")} disabled={disabled || asking || busy !== null}>
        Save PDF
      </Button>
      {laidOut && (
        // The app's own layout, at A4 out of sight, for Print and Save to use.
        <div aria-hidden="true" className="pointer-events-none fixed top-0 -left-[10000px] w-[210mm] print:hidden" inert>
          <FormSheet ref={own} meta={shown} blocks={blocks} campus={campus} />
        </div>
      )}
    </div>
  );
}

/**
 * The form on a grey desk. With a version in force (`official`, from useOfficialPdf) the
 * university's own file, filled in; with none, the app's own layout at A4, scrolling
 * sideways on a narrow screen.
 */
export function FormPreview({
  meta,
  blocks,
  sheet,
  campus,
  label = "Preview of the form",
  library = false,
  pinned,
  official,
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
  /** The official PDF and a way to ask for it again (useOfficialPdf). */
  official?: { state: OfficialState; retry: () => void };
}) {
  const shown = libraryMeta(meta, useLibraryVersion(library ? meta.code?.code : undefined, "student", pinned));
  if (official && official.state.status !== "none") return <OfficialSheet state={official.state} retry={official.retry} label={label} />;
  return (
    <div tabIndex={0} role="region" aria-label={label} className="psu-preview overflow-x-auto rounded-2xl bg-slate-200/70 p-3 ring-1 ring-inset ring-(--role-hairline) sm:p-5">
      <div className="mx-auto w-[210mm] max-w-none shadow-raised">
        <FormSheet ref={sheet} meta={shown} blocks={blocks} campus={campus} />
      </div>
    </div>
  );
}
