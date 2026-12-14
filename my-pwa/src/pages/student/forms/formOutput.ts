/*
|--------------------------------------------------------------------------
| PRINT AND DOWNLOAD FOR THE APP'S OWN FORM LAYOUT (November 2026)
|--------------------------------------------------------------------------
|
| Print: the sheet alone goes into a page of its own (an invisible frame
| with the app's styles), so nothing of the app prints with it: no header,
| no menu, no buttons. The page is A4 with no margin of its own (the sheet
| carries its margins), which also leaves the browser no room for its
| date, title and address lines. When a form runs past one page, the pages
| get room at the top and bottom and are numbered "Page 1 of 2"; a form
| that fits one page has no number.
|
| PDF: written as real text from the same blocks (formPdf.ts).
|
| No Word file (removed December 2026): the forms may not be altered by the
| student. A form with a version in force prints and saves the university's
| own file instead (officialPdf.ts).
|
*/

const A4_HEIGHT_PX = (297 / 25.4) * 96;

function styleCopies(target: Document): Promise<void>[] {
  const loads: Promise<void>[] = [];
  for (const node of Array.from(document.querySelectorAll('style, link[rel="stylesheet"]'))) {
    const copy = node.cloneNode(true) as HTMLElement;
    if (copy instanceof HTMLLinkElement) loads.push(new Promise((resolve) => ((copy.onload = () => resolve()), (copy.onerror = () => resolve()))));
    target.head.appendChild(copy);
  }
  return loads;
}

/** Prints the sheet by itself, on A4, with page numbers only when it runs past one page. */
export async function printSheet(sheet: HTMLElement, title: string): Promise<void> {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  // Laid out at A4 width, out of sight.
  Object.assign(frame.style, { position: "fixed", left: "-10000px", top: "0", width: "210mm", height: "297mm", border: "0" });
  document.body.appendChild(frame);
  const doc = frame.contentDocument!;
  doc.open();
  doc.write(`<!doctype html><html><head><meta charset="utf-8"><title></title></head><body></body></html>`);
  doc.close();
  doc.title = title;
  await Promise.all(styleCopies(doc));
  const base = doc.createElement("style");
  base.textContent = `@page { size: A4; margin: 0; } html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; } .pf-page { box-shadow: none !important; margin: 0 !important; }`;
  doc.head.appendChild(base);
  doc.body.appendChild(doc.importNode(sheet, true));
  await (doc.fonts?.ready ?? Promise.resolve());
  await new Promise((resolve) => setTimeout(resolve, 120));

  const page = doc.querySelector(".pf-page") as HTMLElement;
  if (page.scrollHeight > A4_HEIGHT_PX + 2) {
    // More than one page: room at the top and bottom of every page, and its number at the foot.
    const numbered = doc.createElement("style");
    numbered.textContent = `@page { size: A4; margin: 12mm 0 14mm; @bottom-center { content: "Page " counter(page) " of " counter(pages); font: 9pt Arial, Helvetica, sans-serif; color: #000; } } .pf-page { padding-top: 0 !important; padding-bottom: 0 !important; min-height: 0 !important; }`;
    doc.head.appendChild(numbered);
  }
  const done = () => window.setTimeout(() => frame.remove(), 500);
  frame.contentWindow!.addEventListener("afterprint", done, { once: true });
  frame.contentWindow!.focus();
  frame.contentWindow!.print();
  // Browsers that do not send afterprint: tidy up after a while anyway.
  window.setTimeout(() => frame.isConnected && frame.remove(), 60_000);
}

/** Saves a file to the downloads (a filled library form too, FormButtons.tsx). */
export function downloadBlob(blob: Blob, name: string): void {
  download(blob, name);
}

function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}
