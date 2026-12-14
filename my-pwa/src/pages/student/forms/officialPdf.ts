import { useEffect, useRef, useState } from "react";
import { currentOwner } from "../../../lib/offlineStore";
import { requestServerPdf, serverPdfFile, waitForServerPdf, type LibraryVersion, type PdfAsker } from "../../../lib/formLibrary";
import type { FillData } from "../../../lib/formsCore";

/*
|--------------------------------------------------------------------------
| THE OFFICIAL FORM, AS THE UNIVERSITY ISSUED IT (December 2026)
|--------------------------------------------------------------------------
|
| A form whose template has a version in force is never drawn by the app:
| the university's own file is filled on the server and turned into a PDF
| (POST /api/forms/render, Gotenberg), and that PDF is what the trainee
| sees, prints and saves, so its layout, type and wording are exactly the
| official file's (user, 2026-12-14: "must be strictly followed as is").
|
|   useOfficialPdf(version, data)   the PDF for these answers, remade a
|                                   moment after they stop changing; the
|                                   last one stays shown meanwhile
|   drawPages(pdf)                  its pages as canvases (pdf.js, loaded
|                                   only when a form is shown)
|   printPdf(pdf)                   prints the pages edge to edge (page
|                                   margin 0, so the browser has no room for
|                                   its date, title and address lines)
|
| Offline there is no official copy to show: the page says so and shows it
| once the connection is back. A look-alike is never printed instead.
|
*/

export type OfficialState =
  /** No version in force: the form is the app's own layout. */
  | { status: "none" }
  /** The version in force is still being asked. */
  | { status: "waiting" }
  | { status: "making"; pdf?: Blob }
  | { status: "ready"; pdf: Blob }
  | { status: "offline"; pdf?: Blob }
  | { status: "failed"; pdf?: Blob };

/** Typing pauses this long before the form is remade. */
const SETTLE_MS = 1200;
/** The server is waited for this long before the form counts as not made. */
const MAKE_MS = 60_000;

/** The official PDF for the answers `data`, filled from `version` (undefined while it is asked, null for none). */
export function useOfficialPdf(
  version: LibraryVersion | null | undefined,
  data: FillData | undefined,
  asker: PdfAsker = { role: "student" }
): { state: OfficialState; retry: () => void } {
  // Each result names the answers it was made from: one made from older answers is never "ready".
  const [result, setResult] = useState<{ key: string; state: OfficialState } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const last = useRef<Blob | undefined>(undefined);
  const first = useRef(true);
  const answers = data ? JSON.stringify(data) : "";
  const role = asker.role;
  const studentId = asker.role === "student" ? "" : asker.studentId;
  const key = version ? `${version.id}:${role}:${studentId}:${answers}` : "";

  useEffect(() => {
    if (!version || !answers) return;
    const controller = new AbortController();
    const owner = currentOwner(role);
    const who: PdfAsker = role === "student" ? { role } : { role, studentId };
    const set = (state: OfficialState) => !controller.signal.aborted && setResult({ key, state });
    const make = async () => {
      if (!navigator.onLine) return set({ status: "offline", pdf: last.current });
      set({ status: "making", pdf: last.current });
      const render = await requestServerPdf(version, JSON.parse(answers) as FillData, who);
      if (controller.signal.aborted) return;
      if (!render) return set({ status: navigator.onLine ? "failed" : "offline", pdf: last.current });
      const { render: done, stopped } = await waitForServerPdf(render, MAKE_MS, { signal: controller.signal, role, owner });
      if (stopped || controller.signal.aborted) return;
      if (!done.ready) return set({ status: "failed", pdf: last.current });
      try {
        const pdf = await serverPdfFile(done.id, role);
        if (controller.signal.aborted) return;
        last.current = pdf;
        set({ status: "ready", pdf });
      } catch {
        set({ status: navigator.onLine ? "failed" : "offline", pdf: last.current });
      }
    };
    // The first form at once; after that, once the answers stop changing.
    const timer = window.setTimeout(() => void make(), first.current ? 0 : SETTLE_MS);
    first.current = false;
    // Offline: made as soon as the connection is back.
    const back = () => void make();
    window.addEventListener("online", back);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener("online", back);
    };
  }, [version, answers, key, attempt, role, studentId]);

  const state: OfficialState =
    version === null
      ? { status: "none" }
      : !version || !answers
        ? { status: "waiting" }
        : result?.key === key
          ? result.state
          : // The answers changed: the last form stays shown while the new one is made.
            { status: "making", pdf: result && "pdf" in result.state ? result.state.pdf : undefined };
  return { state, retry: () => setAttempt((n) => n + 1) };
}

type PdfJs = typeof import("pdfjs-dist");
let pdfjs: Promise<PdfJs> | null = null;

/** pdf.js, with its worker served by the app itself. */
function loadPdfJs(): Promise<PdfJs> {
  pdfjs ??= Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url")]).then(([lib, worker]) => {
    lib.GlobalWorkerOptions.workerSrc = worker.default;
    return lib;
  });
  return pdfjs;
}

async function openPdf(pdf: Blob) {
  const lib = await loadPdfJs();
  return lib.getDocument({ data: new Uint8Array(await pdf.arrayBuffer()) });
}

export type DrawnPage = { canvas: HTMLCanvasElement; widthPt: number; heightPt: number };

/** Each page of the PDF drawn on a canvas `pixelsPerPoint` pixels to the point. */
export async function drawPages(pdf: Blob, pixelsPerPoint: number): Promise<DrawnPage[]> {
  const task = await openPdf(pdf);
  const pages: DrawnPage[] = [];
  try {
    const doc = await task.promise;
    for (let n = 1; n <= doc.numPages; n += 1) {
      const page = await doc.getPage(n);
      const size = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: pixelsPerPoint });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const context = canvas.getContext("2d")!;
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, canvasContext: context, viewport }).promise;
      pages.push({ canvas, widthPt: size.width, heightPt: size.height });
    }
  } finally {
    void task.destroy();
  }
  return pages;
}

const MM_PER_PT = 25.4 / 72;

/** Prints the PDF's pages, each filling a sheet of its own size, with nothing of the app or the browser on them. */
export async function printPdf(pdf: Blob): Promise<void> {
  // About 200 dots to the inch: sharp on paper.
  const pages = await drawPages(pdf, 200 / 72);
  if (!pages.length) return;
  const urls = await Promise.all(
    pages.map((page) => new Promise<string>((resolve) => page.canvas.toBlob((blob) => resolve(blob ? URL.createObjectURL(blob) : page.canvas.toDataURL("image/png")), "image/png")))
  );
  const width = (pages[0].widthPt * MM_PER_PT).toFixed(1);
  const height = (pages[0].heightPt * MM_PER_PT).toFixed(1);
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  Object.assign(frame.style, { position: "fixed", left: "-10000px", top: "0", width: `${width}mm`, height: `${height}mm`, border: "0" });
  document.body.appendChild(frame);
  const doc = frame.contentDocument!;
  doc.open();
  doc.write(`<!doctype html><html><head><meta charset="utf-8"><title></title></head><body></body></html>`);
  doc.close();
  const style = doc.createElement("style");
  style.textContent = `@page { size: ${width}mm ${height}mm; margin: 0; } html, body { margin: 0; padding: 0; background: #fff; } img { display: block; width: ${width}mm; height: ${height}mm; break-after: page; } img:last-child { break-after: auto; }`;
  doc.head.appendChild(style);
  await Promise.all(
    urls.map(
      (url) =>
        new Promise<void>((resolve) => {
          const image = doc.createElement("img");
          image.alt = "";
          image.onload = () => resolve();
          image.onerror = () => resolve();
          image.src = url;
          doc.body.appendChild(image);
        })
    )
  );
  const tidy = () =>
    window.setTimeout(() => {
      frame.remove();
      for (const url of urls) if (url.startsWith("blob:")) URL.revokeObjectURL(url);
    }, 500);
  frame.contentWindow!.addEventListener("afterprint", tidy, { once: true });
  frame.contentWindow!.focus();
  frame.contentWindow!.print();
  // Browsers that do not send afterprint: tidied after a while anyway.
  window.setTimeout(() => frame.isConnected && tidy(), 60_000);
}
