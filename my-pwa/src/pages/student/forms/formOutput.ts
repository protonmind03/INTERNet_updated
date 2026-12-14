import { campusOf, isLine, styledOf, type Block, type Cell, type DocMeta, type Run, type Signature } from "./formModel";

/*
|--------------------------------------------------------------------------
| PRINT, PDF AND WORD FOR THE PRE-OJT FORMS (November 2026)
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
| Word: the form's blocks (formModel.ts) written as a .docx with the same
| order, tables, lines and signatures, in Arial on A4, to edit freely. A
| `frame` form (DocMeta) is one ruled table round the head and the body.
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

/** The seal from the sheet, as a PNG for the Word file (null when it cannot be drawn). */
async function sealPng(sheet: HTMLElement): Promise<ArrayBuffer | null> {
  // The seal is the university's own picture (brand/PsuSeal.tsx), served by the app itself.
  const shown = sheet.querySelector<HTMLImageElement>(".pf-seal img");
  if (!shown?.currentSrc && !shown?.src) return null;
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("seal"));
      image.src = shown.currentSrc || shown.src;
    });
    const canvas = document.createElement("canvas");
    canvas.width = 300;
    canvas.height = 300;
    canvas.getContext("2d")!.drawImage(image, 0, 0, 300, 300);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    return blob ? await blob.arrayBuffer() : null;
  } catch {
    return null;
  }
}

const SPACE = String.fromCharCode(160);
const CHECK = String.fromCharCode(0x2713);

const BLANK: Record<"s" | "m" | "l", number> = { s: 10, m: 20, l: 34 };

/** Saves the form as an editable Word file on A4, built from the same blocks as the sheet. */
export async function saveFormDocx(meta: DocMeta, blocks: Block[], sheet: HTMLElement, fileName: string, campusName?: string): Promise<void> {
  const campus = campusOf(campusName);
  const docx = await import("docx");
  const { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, AlignmentType, BorderStyle, ImageRun, VerticalAlign, TableLayoutType, LineRuleType } = docx;
  // A4 less the side margins, in twips: 16 mm, or 12.7 mm (720) for a framed form, as its official file has.
  const PAGE_WIDTH = 11906 - 2 * (meta.frame ? 720 : 907);
  // Inside a frame the content is narrower by the frame cell's side margins.
  const WIDTH = meta.frame ? PAGE_WIDTH - 240 : PAGE_WIDTH;
  const none = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
  const noBorders = { top: none, bottom: none, left: none, right: none, insideHorizontal: none, insideVertical: none };
  const thin = { style: BorderStyle.SINGLE, size: 6, color: "000000" };
  const ruled = { top: thin, bottom: thin, left: thin, right: thin, insideHorizontal: thin, insideVertical: thin };

  const textRuns = (list: Run[], options: { italic?: boolean; size?: number } = {}) =>
    list.flatMap((run) => {
      if (typeof run === "string") return run.split("\n").map((piece, index) => new TextRun({ text: piece, italics: options.italic, size: options.size, break: index > 0 ? 1 : undefined }));
      if (!isLine(run)) {
        const { t, b, i, u } = styledOf(run);
        return new TextRun({ text: t, bold: b, italics: i || options.italic, underline: u ? {} : undefined, size: options.size });
      }
      // What was filled in: plain type on the line (formModel.ts, DocMeta).
      const value = run.upper ? run.v.toUpperCase() : run.v;
      return new TextRun({ text: value ? `${SPACE}${value}${SPACE}` : SPACE.repeat(BLANK[run.w]), underline: {}, italics: options.italic, size: options.size });
    });

  const signatureCell = (item: Signature, width: number) =>
    new TableCell({
      width: { size: width, type: WidthType.DXA },
      borders: noBorders,
      children: [
        ...(item.lead ? [new Paragraph({ children: [new TextRun({ text: item.lead, bold: item.leadBold })], spacing: { after: 120 } })] : []),
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: meta.frame ? 280 : 360 },
          border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: "000000", space: 1 } },
          children: [new TextRun({ text: (item.name || "").toUpperCase() || "\u00a0" })],
        }),
        new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: item.title, italics: !meta.uprightTitles, size: 17 })] }),
        ...(item.after ?? []).map((row, index) => new Paragraph({ spacing: { before: index === 0 ? 120 : 0 }, children: textRuns(row, { size: 19 }) })),
      ],
    });

  const framed = Boolean(meta.frame);
  const labelsBold = meta.labels === "bold";
  const children: (InstanceType<typeof Paragraph> | InstanceType<typeof Table>)[] = [];

  // The university's head: the seal (left of the title in a framed form, right of it otherwise), the titles, the form's code.
  const seal = await sealPng(sheet);
  const sealCell = new TableCell({
    width: { size: 1500, type: WidthType.DXA },
    borders: noBorders,
    verticalAlign: VerticalAlign.CENTER,
    children: [new Paragraph({ alignment: framed ? AlignmentType.LEFT : AlignmentType.RIGHT, children: seal ? [new ImageRun({ type: "png", data: seal, transformation: { width: 76, height: 76 } })] : [] })],
  });
  const codeLines = () => (meta.code ? [meta.code.code, meta.code.rev, meta.code.date].map((text) => new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text, bold: true, italics: true, size: 15 })] })) : []);
  // A framed form keeps its code in the head box's right corner; the others print it above the head, at the right.
  const codeCell = new TableCell({ width: { size: 1500, type: WidthType.DXA }, borders: noBorders, children: framed ? [...codeLines(), new Paragraph({ children: [] })] : [new Paragraph({ children: [] })] });
  if (!framed) children.push(...codeLines());
  const campusRun = new TextRun({ text: `${campus} Campus`, size: 18, ...(meta.campusPlain ? {} : { bold: true, italics: true, underline: {} }) });
  const head = new Table({
      width: { size: WIDTH, type: WidthType.DXA },
      layout: TableLayoutType.FIXED,
      // Without the grid's widths some readers (LibreOffice) split the head in three equal parts and break the title.
      columnWidths: [1500, WIDTH - 3000, 1500],
      borders: noBorders,
      rows: [
        new TableRow({
          children: [
            framed ? sealCell : codeCell,
            new TableCell({
              width: { size: WIDTH - 3000, type: WidthType.DXA },
              borders: noBorders,
              verticalAlign: VerticalAlign.CENTER,
              children: [
                ...(meta.heading ?? meta.title).split("\n").map((text) => new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: text.toUpperCase(), bold: true, size: 32 })] })),
                new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: "PANGASINAN STATE UNIVERSITY", size: 18 })] }),
                new Paragraph({ alignment: AlignmentType.CENTER, children: [campusRun] }),
              ],
            }),
            framed ? codeCell : sealCell,
          ],
        }),
      ],
    });
  if (!framed) children.push(head, new Paragraph({ spacing: { after: 120 }, children: [] }));

  /** The space after a table or a signature row: a small one in a framed form, which keeps to its page. */
  const spacer = (after: number) => new Paragraph({ spacing: { after: framed ? 0 : after }, run: framed ? { size: 6 } : undefined, children: [] });
  /**
   * A framed form is one ruled table: the head, then a row for each section heading, each ruled signature row
   * and each run of blocks between them, so every rule crosses the frame from edge to edge.
   */
  const frameRows: (InstanceType<typeof Paragraph> | InstanceType<typeof Table>)[][] = [];
  const newFrameRow = () => {
    if (!framed || !children.length) return;
    frameRows.push(children.splice(0));
  };

  for (const block of blocks) {
    if (block.kind === "section") {
      newFrameRow();
      children.push(new Paragraph({ spacing: framed ? { before: 20, after: 20 } : { before: 200, after: 80 }, children: [new TextRun({ text: block.title.toUpperCase(), bold: true })] }));
      newFrameRow();
    } else if (block.kind === "gap") {
      children.push(new Paragraph({ spacing: { after: Math.round(block.mm * 57) }, children: [] }));
    } else if (block.kind === "para") {
      children.push(
        new Paragraph({
          alignment: block.align === "left" ? AlignmentType.LEFT : block.align === "center" ? AlignmentType.CENTER : AlignmentType.JUSTIFIED,
          spacing: { after: framed ? 60 : 120, line: framed ? 264 : 300 },
          children: textRuns(block.runs, { italic: block.italic, size: block.size ? Math.round(block.size * 2) : undefined }),
        })
      );
    } else if (block.kind === "list") {
      block.items.forEach((item, index) => {
        const mark = block.style === "alpha" ? `${String.fromCharCode(97 + index)}.` : `${index + 1}.`;
        children.push(
          new Paragraph({
            alignment: AlignmentType.JUSTIFIED,
            indent: { left: 400, hanging: 400 },
            spacing: { after: 80, line: 300 },
            children: [new TextRun({ text: `${mark}\t` }), ...textRuns(item)],
            tabStops: [{ type: "left", position: 400 }],
          })
        );
      });
    } else if (block.kind === "signatures") {
      const columns = block.columns === 1 ? 1 : 2;
      const cellWidth = columns === 1 ? Math.round(WIDTH * 0.5) : Math.round(WIDTH / 2);
      const rows = [];
      if (framed && block.ruled) newFrameRow();
      for (let index = 0; index < block.items.length; index += columns) {
        rows.push(new TableRow({ children: block.items.slice(index, index + columns).map((item) => signatureCell(item, cellWidth)).concat(columns === 2 && index + 1 >= block.items.length ? [new TableCell({ width: { size: cellWidth, type: WidthType.DXA }, borders: noBorders, children: [new Paragraph({ children: [] })] })] : []) }));
      }
      children.push(
        new Table({
          width: { size: columns === 1 ? cellWidth : WIDTH, type: WidthType.DXA },
          alignment: block.align === "left" ? AlignmentType.LEFT : block.align === "right" ? AlignmentType.RIGHT : AlignmentType.CENTER,
          layout: TableLayoutType.FIXED,
          // A ruled row in a framed form (its own row of the frame): a rule between its two columns.
          borders: framed && block.ruled && columns === 2 ? { ...noBorders, insideVertical: thin } : noBorders,
          rows,
        }),
        spacer(80)
      );
    } else if (block.kind === "table") {
      const widths = block.cols.map((share) => Math.round((WIDTH * share) / 100));
      const headCount = block.head ?? 0;
      const alignOf = (content: Cell) => {
        const align = content.align ?? (content.head ? "center" : "left");
        return align === "center" ? AlignmentType.CENTER : align === "right" ? AlignmentType.RIGHT : AlignmentType.LEFT;
      };
      const cell = (content: Cell, index: number) => {
        const raw = (content.label ? content.text : content.v) ?? "";
        const text = content.plain ? raw : raw.toUpperCase();
        const size = Math.round((content.size ?? (content.label ? 8.3 : 9.5)) * 2);
        // A form that prints its labels in bold: every label, unless the cell says `bold: false`.
        const bold = content.bold ?? Boolean(content.head || (content.label && labelsBold));
        const shown = content.mark === "check" ? CHECK : content.mark === "circle" ? `( ${text} )` : text;
        return new TableCell({
          width: { size: widths.slice(index, index + (content.span ?? 1)).reduce((a, b) => a + b, 0), type: WidthType.DXA },
          columnSpan: content.span,
          rowSpan: content.rows,
          verticalAlign: content.top ? VerticalAlign.TOP : VerticalAlign.CENTER,
          margins: framed ? { top: 25, bottom: 25, left: 90, right: 90 } : { top: 50, bottom: 50, left: 90, right: 90 },
          // An empty cell in a framed form takes no more than its row's height (the Time Frame's 28 day rows).
          children: !shown && framed ? [new Paragraph({ spacing: { line: 140, lineRule: LineRuleType.EXACT }, children: [] })] : shown.split("\n").map(
            (piece, line) =>
              new Paragraph({
                alignment: content.mark ? AlignmentType.CENTER : alignOf(content),
                // `firstBold`: the first line in bold, the rest plain ("INTERNSHIP GRADE" over its formula).
                children: [new TextRun({ text: piece, size: content.mark === "check" ? 24 : size, bold: (content.firstBold && line === 0) || bold || Boolean(content.mark), italics: content.italic })],
              })
          ),
        });
      };
      // Cells joined across rows hold their columns in the rows below (Word adds the joined parts itself).
      const held = block.cols.map(() => 0);
      const rows = block.rows.map((row, rowIndex) => {
        let column = 0;
        const cells = row.map((content) => {
          while (column < held.length && held[column] > 0) column += 1;
          const made = cell(content, column);
          for (let index = column; index < column + (content.span ?? 1); index += 1) held[index] = content.rows ?? 1;
          column += content.span ?? 1;
          return made;
        });
        for (let index = 0; index < held.length; index += 1) if (held[index] > 0) held[index] -= 1;
        return new TableRow({
          tableHeader: rowIndex < headCount || undefined,
          cantSplit: rowIndex < headCount || undefined,
          // A row with nothing in it yet is exactly its height in a framed form (rows to write on stay on the page);
          // a row with words grows as they need.
          height:
            rowIndex >= headCount && block.rowMm
              ? { value: Math.round(block.rowMm * 56.7), rule: framed && row.every((content) => !(content.label ? content.text : content.v) && !content.mark) ? "exact" : "atLeast" }
              : undefined,
          children: cells,
        });
      });
      for (let index = 0; index < (block.empty ?? 0); index += 1) {
        rows.push(new TableRow({ height: { value: block.rowMm ? Math.round(block.rowMm * 56.7) : framed ? 250 : 360, rule: "atLeast" }, children: widths.map((width) => new TableCell({ width: { size: width, type: WidthType.DXA }, children: [new Paragraph({ spacing: framed ? { line: 140, lineRule: LineRuleType.EXACT } : undefined, children: [] })] })) }));
      }
      children.push(new Table({ width: { size: WIDTH, type: WidthType.DXA }, layout: TableLayoutType.FIXED, borders: ruled, columnWidths: widths, rows }), spacer(60));
    } else if (block.kind === "box") {
      children.push(
        new Table({
          width: { size: WIDTH, type: WidthType.DXA },
          layout: TableLayoutType.FIXED,
          borders: ruled,
          columnWidths: [WIDTH],
          rows: [
            new TableRow({
              height: { value: Math.round(block.mm * 56.7), rule: "atLeast" },
              children: [
                new TableCell({
                  width: { size: WIDTH, type: WidthType.DXA },
                  margins: { top: 80, bottom: 80, left: 100, right: 100 },
                  children: [
                    new Paragraph({ children: [new TextRun({ text: block.title.toUpperCase(), bold: true })] }),
                    ...block.text.split("\n").map((piece) => new Paragraph({ children: [new TextRun({ text: piece, size: 19 })] })),
                  ],
                }),
              ],
            }),
          ],
        }),
        spacer(60)
      );
    } else if (block.kind === "checks") {
      const columns = block.columns === 2 ? 2 : 1;
      const cellWidth = Math.round(WIDTH / columns);
      const tick = (item: { text: string; on: boolean }) =>
        new TableCell({
          width: { size: cellWidth, type: WidthType.DXA },
          borders: noBorders,
          children: [
            new Paragraph({
              children: [new TextRun({ text: item.on ? `${SPACE}${SPACE}${CHECK}${SPACE}${SPACE}` : SPACE.repeat(8), underline: {}, bold: true }), new TextRun({ text: ` ${item.text}`, size: 19, italics: block.italic })],
            }),
          ],
        });
      const rows = [];
      for (let index = 0; index < block.items.length; index += columns) {
        const row = block.items.slice(index, index + columns).map(tick);
        while (row.length < columns) row.push(new TableCell({ width: { size: cellWidth, type: WidthType.DXA }, borders: noBorders, children: [new Paragraph({ children: [] })] }));
        rows.push(new TableRow({ children: row }));
      }
      children.push(new Table({ width: { size: WIDTH, type: WidthType.DXA }, layout: TableLayoutType.FIXED, borders: noBorders, columnWidths: Array.from({ length: columns }, () => cellWidth), rows }), spacer(60));
    }
  }

  // A framed form: one ruled table, the head in its first row, then the rows gathered above.
  newFrameRow();
  const frameCell = (content: (InstanceType<typeof Paragraph> | InstanceType<typeof Table>)[]) =>
    new TableCell({
      width: { size: PAGE_WIDTH, type: WidthType.DXA },
      margins: { top: 40, bottom: 40, left: 120, right: 120 },
      // Word needs a cell to end with a paragraph.
      children: content[content.length - 1] instanceof Paragraph ? content : [...content, spacer(0)],
    });
  const page = framed
    ? [
        new Table({
          width: { size: PAGE_WIDTH, type: WidthType.DXA },
          layout: TableLayoutType.FIXED,
          columnWidths: [PAGE_WIDTH],
          borders: ruled,
          rows: [[head], ...frameRows].map((content) => new TableRow({ children: [frameCell(content)] })),
        }),
      ]
    : children;

  const file = new Document({
    creator: "INTERNet",
    title: meta.title,
    styles: { default: { document: { run: { font: "Arial", size: 20 } } } },
    sections: [{ properties: { page: { size: { width: 11906, height: 16838 }, margin: framed ? { top: 400, bottom: 400, left: 720, right: 720 } : { top: 794, bottom: 794, left: 907, right: 907 } } }, children: page }],
  });
  download(await Packer.toBlob(file), `${fileName}.docx`);
}
