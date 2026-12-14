import { campusOf, isLine, styledOf, type Block, type Cell, type DocMeta, type Line, type Run, type Signature } from "./formModel";

/*
|--------------------------------------------------------------------------
| THE PRE-OJT FORMS AS A REAL PDF (November 2026)
|--------------------------------------------------------------------------
|
| Written straight from the form's blocks (formModel.ts) with jsPDF: real
| text in Helvetica (Arial's metrics), real lines and ruled tables on an A4
| page, laid out by the same rules as the sheet on screen (FormSheet.tsx and
| index.css "pf-"): 10 pt body, 16 pt title, 8.3 pt labels, 16 mm sides.
| The text stays sharp at any zoom and can be searched and copied. A form
| that runs past one page is numbered "Page 1 of 2"; one page has no number.
| A `frame` form (DocMeta) is drawn inside one ruled frame on every page,
| its head boxed, its section headings and signature rows ruled across.
|
*/

const PT = 0.3528; // mm per point
const PAGE = { w: 210, h: 297 };

type Font = "normal" | "bold" | "italic" | "bolditalic";

type Token =
  | { kind: "word"; text: string; font: Font; width: number; underline?: boolean }
  | { kind: "space"; width: number }
  | { kind: "line"; text: string; width: number }
  | { kind: "break" };

export async function saveFormPdf(meta: DocMeta, blocks: Block[], sheet: HTMLElement | null, fileName: string, campusName?: string): Promise<void> {
  const campus = campusOf(campusName);
  const { jsPDF } = await import("jspdf");
  const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const compact = Boolean(meta.compact);
  const framed = Boolean(meta.frame);
  // A framed form uses its official file's narrow margins (12.7 mm to the frame), as the sheet does (index.css).
  const M = framed
    ? { left: 15.7, right: 15.7, top: compact ? 8.5 : 11.5, bottom: compact ? 6 : 8 }
    : { left: 16, right: 16, top: compact ? 10 : 13, bottom: compact ? 10 : 12 };
  const W = PAGE.w - M.left - M.right;
  /** Framed and set tight to keep one page (FM-01): shorter blank rows and signature lines. */
  const tight = framed && compact;
  const labelsBold = meta.labels === "bold";
  // The frame stands 3 mm outside the text, as the sheet's padding does (index.css, .pf-page--frame).
  const F = { left: M.left - 3, right: PAGE.w - M.right + 3 };
  const BODY = 10;
  const LH = 1.38;
  let y = M.top;

  const font = (style: Font, size = BODY) => {
    pdf.setFont("helvetica", style);
    pdf.setFontSize(size);
  };
  const lineHeight = (size = BODY) => size * PT * LH;
  /** Where the frame starts on this page (the head's top on the first, the page's top after). */
  let frameTop = M.top;
  const closeFrame = (bottom: number) => {
    if (!framed) return;
    pdf.setLineWidth(0.35);
    pdf.rect(F.left, frameTop, F.right - F.left, bottom - frameTop);
  };
  const newPage = () => {
    closeFrame(PAGE.h - M.bottom);
    pdf.addPage();
    y = M.top;
    frameTop = y;
    // Room under the frame's top edge on the new page.
    if (framed) y += 1.5;
  };
  /** A rule across the frame, from edge to edge (a section heading's row, a signature row). */
  const rule = (at: number) => {
    pdf.setLineWidth(0.26);
    pdf.line(F.left, at, F.right, at);
  };
  const room = (needed: number) => {
    if (y + needed > PAGE.h - M.bottom) newPage();
  };

  /* ----- Running text with lines to fill ----- */

  const LINE_MIN: Record<Line["w"], number> = { s: 16, m: 32, l: 58 };

  const tokens = (runs: Run[], italic = false, size = BODY): Token[] => {
    const list: Token[] = [];
    const plain: Font = italic ? "italic" : "normal";
    for (const run of runs) {
      if (typeof run === "string") {
        // A new line inside the words starts a new line on the page.
        const pieces = run.split("\n");
        if (pieces.length > 1) {
          pieces.forEach((piece, index) => {
            if (index > 0) list.push({ kind: "break" });
            if (piece) list.push(...tokens([piece], italic, size));
          });
          continue;
        }
        for (const part of run.split(/(\s+)/)) {
          if (!part) continue;
          if (/^\s+$/.test(part)) {
            font(plain, size);
            list.push({ kind: "space", width: pdf.getTextWidth(" ") });
          } else {
            font(plain, size);
            list.push({ kind: "word", text: part, font: plain, width: pdf.getTextWidth(part) });
          }
        }
      } else if (!isLine(run)) {
        const { t, b, i, u } = styledOf(run);
        const slanted = i || italic;
        const style: Font = b ? (slanted ? "bolditalic" : "bold") : slanted ? "italic" : "normal";
        for (const part of t.split(/(\s+)/)) {
          if (!part) continue;
          font(style, size);
          // An underlined phrase keeps its rule under the spaces between its words too.
          list.push(/^\s+$/.test(part) ? { kind: "space", width: pdf.getTextWidth(" ") } : { kind: "word", text: part, font: style, width: pdf.getTextWidth(part), underline: u });
        }
      } else {
        // What was filled in: plain type on the line (formModel.ts, DocMeta).
        const value = run.upper ? run.v.toUpperCase() : run.v;
        font("normal", size);
        list.push({ kind: "line", text: value, width: Math.max(LINE_MIN[run.w], value ? pdf.getTextWidth(value) + 2.4 : 0) });
      }
    }
    return list;
  };

  /** Lays the runs out in `width`, from `x`, and returns the height used. */
  const paragraph = (runs: Run[], x: number, width: number, options: { italic?: boolean; align?: "justify" | "left" | "center"; size?: number; draw?: boolean } = {}): number => {
    const size = options.size ?? BODY;
    const lh = lineHeight(size);
    const all = tokens(runs, options.italic, size);
    // Break into lines.
    const lines: { items: Token[]; forced: boolean }[] = [];
    let current: Token[] = [];
    let used = 0;
    const flush = (forced: boolean) => {
      while (current.length && current[current.length - 1].kind === "space") current.pop();
      lines.push({ items: current, forced });
      current = [];
      used = 0;
    };
    for (const token of all) {
      if (token.kind === "break") {
        flush(true);
        continue;
      }
      if (token.kind === "space" && current.length === 0) continue;
      const tokenWidth = token.width;
      if (used + tokenWidth > width + 0.01 && token.kind !== "space" && current.length) flush(false);
      if (token.kind === "space" && current.length === 0) continue;
      current.push(token);
      used += tokenWidth;
    }
    flush(true);

    if (options.draw !== false) {
      lines.forEach((line, index) => {
        room(lh);
        const natural = line.items.reduce((sum, item) => sum + (item.kind === "break" ? 0 : item.width), 0);
        const spaces = line.items.filter((item) => item.kind === "space").length;
        const last = index === lines.length - 1 || line.forced;
        const align = options.align ?? "justify";
        const extra = align === "justify" && !last && spaces > 0 ? (width - natural) / spaces : 0;
        let cursor = align === "center" ? x + (width - natural) / 2 : x;
        const baseline = y + lh * 0.72;
        for (const item of line.items) {
          if (item.kind === "space") {
            cursor += item.width + extra;
          } else if (item.kind === "word") {
            font(item.font, size);
            pdf.text(item.text, cursor, baseline);
            if (item.underline) {
              pdf.setLineWidth(0.2);
              pdf.line(cursor, baseline + 0.7, cursor + item.width, baseline + 0.7);
            }
            cursor += item.width;
          } else if (item.kind === "line") {
            if (item.text) {
              font("normal", size);
              pdf.text(item.text, cursor + item.width / 2, baseline, { align: "center" });
            }
            pdf.setLineWidth(0.26);
            pdf.line(cursor, baseline + 0.9, cursor + item.width, baseline + 0.9);
            cursor += item.width;
          }
        }
        y += lh;
      });
    }
    return lines.length * lh;
  };

  /* ----- The head ----- */

  const seal = sheet ? await sealDataUrl(sheet) : null;
  // Without a frame the seal stands at the title's right, under the form's code (index.css, .pf-head).
  const headTop = y + (framed ? 0 : 7);
  frameTop = headTop - (framed ? 1.5 : 0);
  // A framed form: the seal at the left of the title. Otherwise it stands at the title's right.
  const sealMm = tight ? 17 : 20;
  if (seal) pdf.addImage(seal, "JPEG", framed ? M.left : PAGE.w - M.right - sealMm, headTop, sealMm, sealMm);
  if (meta.code) {
    font("bolditalic", 7.5);
    // In a framed form the code sits in the head box's right corner; otherwise above the head, at the right.
    const codeTop = framed ? headTop + 2.5 : headTop - 10;
    [meta.code.code, meta.code.rev, meta.code.date].forEach((text, index) => pdf.text(text, PAGE.w - M.right - (framed ? 1 : 0), codeTop + index * 2.9, { align: "right" }));
  }
  font("bold", 16);
  const titleLines = (meta.heading ?? meta.title)
    .split("\n")
    .flatMap((part) => pdf.splitTextToSize(part.toUpperCase(), W - 50) as string[]);
  let ty = headTop + (titleLines.length > 1 ? 4.5 : tight ? 6.5 : 7.5);
  for (const text of titleLines) {
    pdf.text(text, PAGE.w / 2, ty, { align: "center" });
    ty += 16 * PT * 1.15;
  }
  font("normal", 9);
  pdf.text("PANGASINAN STATE UNIVERSITY", PAGE.w / 2, ty, { align: "center" });
  ty += 9 * PT * 1.25;
  // "Lingayen Campus": plain on FM-01, bold italic underlined on the others.
  font(meta.campusPlain ? "normal" : "bolditalic", 9);
  const campusLine = `${campus} Campus`;
  const campusWidth = pdf.getTextWidth(campusLine);
  pdf.text(campusLine, PAGE.w / 2, ty, { align: "center" });
  if (!meta.campusPlain) {
    pdf.setLineWidth(0.2);
    pdf.line(PAGE.w / 2 - campusWidth / 2, ty + 0.6, PAGE.w / 2 + campusWidth / 2, ty + 0.6);
  }
  y = Math.max(headTop + sealMm + 1, ty + 2.5);
  if (framed) {
    // The head's box: its foot is the frame's first rule.
    pdf.setLineWidth(0.35);
    pdf.line(F.left, y, F.right, y);
    y += 2;
  } else {
    y += compact ? 1.5 : 2.5;
  }

  /* ----- Ticks and tables ----- */

  function drawCheck(cx: number, cy: number, s: number) {
    pdf.setLineWidth(0.45);
    pdf.line(cx - s * 0.45, cy, cx - s * 0.1, cy + s * 0.4);
    pdf.line(cx - s * 0.1, cy + s * 0.4, cx + s * 0.55, cy - s * 0.5);
  }

  type Placed = { cell: Cell; x: number; width: number; size: number; style: Font; lines: string[]; row: number; rows: number; need: number };

  /**
   * A ruled table: cells joined across columns (`span`) and rows (`rows`),
   * the column names (`head` rows) again at the top of every page the
   * table runs onto, and a row taller than what is left of the page (a long
   * week in the weekly report) carried on to the next.
   */
  function table(block: Extract<Block, { kind: "table" }>) {
    const widths = block.cols.map((share) => (W * share) / 100);
    const xs = widths.map((_, index) => M.left + widths.slice(0, index).reduce((a, b) => a + b, 0));
    const pad = { x: 1.6, y: compact ? 0.75 : 1.1 };
    const rows: Cell[][] = [...block.rows, ...Array.from({ length: block.empty ?? 0 }, () => block.cols.map((): Cell => ({ v: "" })))];
    const headCount = block.head ?? 0;
    const lhOf = (size: number) => size * PT * 1.25;

    // Each cell on the grid, past the columns a cell from a row above still holds.
    const held = block.cols.map(() => 0);
    const grid: Placed[][] = rows.map((row, rowIndex) => {
      const placed: Placed[] = [];
      let column = 0;
      for (const cell of row) {
        while (column < held.length && held[column] > 0) column += 1;
        const span = cell.span ?? 1;
        const width = widths.slice(column, column + span).reduce((a, b) => a + b, 0);
        const size = cell.size ?? (cell.label ? 8.3 : 9.5);
        // A form that prints its labels in bold: every label, unless the cell says `bold: false`.
        const bold = cell.bold ?? (cell.head || (cell.label && labelsBold));
        const style: Font = bold ? (cell.italic ? "bolditalic" : "bold") : cell.italic ? "italic" : "normal";
        font(style, size);
        const raw = (cell.label ? cell.text : cell.v) ?? "";
        const text = cell.plain ? raw : raw.toUpperCase();
        const lines = cell.mark === "check" || !text ? [] : (pdf.splitTextToSize(text, width - 2 * pad.x) as string[]);
        // An empty cell asks for no room of its own when the table sets a row height.
        const need = !lines.length && block.rowMm ? 0 : Math.max(1, lines.length) * lhOf(size) + 2 * pad.y + (cell.mark === "circle" ? 1.2 : 0);
        placed.push({ cell, x: xs[column] ?? M.left, width, size, style, lines, row: rowIndex, rows: cell.rows ?? 1, need });
        for (let index = column; index < column + span; index += 1) held[index] = cell.rows ?? 1;
        column += span;
      }
      for (let index = 0; index < held.length; index += 1) if (held[index] > 0) held[index] -= 1;
      return placed;
    });

    const least = (rowIndex: number) => (rowIndex >= block.rows.length ? block.rowMm ?? (tight ? 4.4 : compact ? 5 : 6) : rowIndex >= headCount && block.rowMm ? block.rowMm : 0);
    const heights = rows.map((_, rowIndex) => Math.max(least(rowIndex), ...grid[rowIndex].filter((item) => item.rows === 1).map((item) => item.need)));
    // A cell joined across rows: the last of its rows grows when the cell needs more room.
    for (const item of grid.flat()) {
      if (item.rows < 2) continue;
      const sum = heights.slice(item.row, item.row + item.rows).reduce((a, b) => a + b, 0);
      if (item.need > sum) heights[item.row + item.rows - 1] += item.need - sum;
    }
    const span = (from: number, count: number) => heights.slice(from, from + count).reduce((a, b) => a + b, 0);

    const drawCell = (item: Placed, top: number, height: number, lines = item.lines) => {
      pdf.setLineWidth(0.26);
      pdf.rect(item.x, top, item.width, height);
      if (item.cell.mark === "check") {
        drawCheck(item.x + item.width / 2, top + height / 2, 3.4);
        return;
      }
      font(item.style, item.size);
      const lh = lhOf(item.size);
      let baseline = (item.cell.top ? top + pad.y : top + (height - lines.length * lh) / 2) + item.size * PT * 0.95;
      const align = item.cell.align ?? (item.cell.head ? "center" : "left");
      const tx = align === "center" ? item.x + item.width / 2 : align === "right" ? item.x + item.width - pad.x : item.x + pad.x;
      // `firstBold`: the cell's first line in bold, the rest plain ("INTERNSHIP GRADE" over its formula).
      const firstLine = item.cell.firstBold ? (pdf.splitTextToSize(((item.cell.label ? item.cell.text : item.cell.v) ?? "").split("\n")[0], item.width - 2 * pad.x) as string[]).length : 0;
      if (item.cell.mark === "circle" && lines.length) {
        pdf.setLineWidth(0.32);
        pdf.circle(tx, baseline - item.size * PT * 0.36, Math.max(pdf.getTextWidth(lines[0]) / 2 + 1, 2.5));
        font(item.style === "normal" ? "bold" : item.style, item.size);
      }
      lines.forEach((text, index) => {
        if (firstLine) font(index < firstLine ? "bold" : item.style, item.size);
        pdf.text(text, tx, baseline, { align });
        baseline += lh;
      });
    };

    const drawRows = (from: number, to: number) => {
      let top = y;
      for (let rowIndex = from; rowIndex <= to; rowIndex += 1) {
        for (const item of grid[rowIndex]) drawCell(item, top, span(item.row, item.rows));
        top += heights[rowIndex];
      }
      y = top;
    };
    const bottom = PAGE.h - M.bottom;
    const headHeight = span(0, headCount);
    const nextPage = () => {
      newPage();
      if (headCount) drawRows(0, headCount - 1);
    };

    // Rows joined by a cell are kept together.
    const bands: [number, number][] = [];
    for (let start = 0; start < rows.length; ) {
      let end = start;
      for (let rowIndex = start; rowIndex <= end; rowIndex += 1) for (const item of grid[rowIndex]) end = Math.max(end, rowIndex + item.rows - 1);
      bands.push([start, Math.min(end, rows.length - 1)]);
      start = end + 1;
    }

    for (const [from, to] of bands) {
      const height = span(from, to - from + 1);
      if (from < headCount) {
        // The column names never sit alone at the foot of a page.
        room(height + (heights[headCount] ? Math.min(heights[headCount], 20) : 0));
        drawRows(from, to);
        continue;
      }
      if (y + height <= bottom) {
        drawRows(from, to);
        continue;
      }
      if (from !== to || height <= (bottom - M.top - headHeight) * 0.4) {
        nextPage();
        drawRows(from, to);
        continue;
      }
      // One tall row: as many of its lines as fit, the rest on the next page.
      let remaining = grid[from].map((item) => item.lines);
      for (;;) {
        const room = bottom - y;
        const fits = grid[from].map((item) => Math.max(0, Math.floor((room - 2 * pad.y) / lhOf(item.size))));
        if (remaining.every((lines, index) => lines.length <= fits[index])) {
          const last = Math.max(least(from), ...remaining.map((lines, index) => Math.max(1, lines.length) * lhOf(grid[from][index].size) + 2 * pad.y));
          grid[from].forEach((item, index) => drawCell(item, y, last, remaining[index]));
          y += last;
          break;
        }
        if (Math.min(...fits) < 3) {
          nextPage();
          continue;
        }
        grid[from].forEach((item, index) => drawCell(item, y, room, remaining[index].slice(0, fits[index])));
        remaining = remaining.map((lines, index) => lines.slice(fits[index]));
        nextPage();
      }
    }
  }

  /* ----- The blocks ----- */

  const signature = (item: Signature, x: number, width: number, draw: boolean): number => {
    const top = y;
    let h = 0;
    if (item.lead !== undefined) h += lineHeight();
    if (draw && item.lead?.trim()) {
      font(item.leadBold ? "bold" : "normal");
      pdf.text(item.lead, x, top + lineHeight() * 0.72);
    }
    h += item.lead ? (tight ? 3.4 : compact ? 4.5 : 5) : tight ? 4.4 : compact ? 5.5 : 7;
    const nameBase = top + h + lineHeight() * 0.72;
    if (draw && item.name?.trim()) {
      font("normal");
      pdf.text(item.name.toUpperCase(), x + width / 2, nameBase, { align: "center" });
    }
    if (draw) {
      pdf.setLineWidth(0.26);
      pdf.line(x, nameBase + 1.1, x + width, nameBase + 1.1);
    }
    h += lineHeight() + 1.2;
    if (draw) {
      font(meta.uprightTitles ? "normal" : "italic", 8.3);
      pdf.text(item.title, x + width / 2, top + h + 8.3 * PT, { align: "center" });
    }
    h += 8.3 * PT * 1.4;
    if (item.after) {
      h += 1.5;
      const saved = y;
      y = top + h;
      for (const row of item.after) h += paragraph(row, x, width, { align: "left", size: 9.5, draw });
      y = saved;
    }
    return h;
  };

  for (const [index, block] of blocks.entries()) {
    if (block.kind === "section") {
      room(lineHeight() * 3);
      if (framed) {
        // A ruled row across the frame.
        // No rule of its own at the top of the form or of a page: the frame's edge is there.
        const first = index === 0 || y <= M.top + 2;
        if (!first) y += tight ? 0.6 : 1.2;
        if (!first) rule(y);
        y += tight ? 0.5 : 0.8;
        font("bold");
        pdf.text(block.title.toUpperCase(), M.left, y + lineHeight() * 0.72);
        y += lineHeight() + (tight ? 0.2 : 0.6);
        rule(y);
        y += tight ? 1 : 1.4;
        continue;
      }
      y += compact ? 1.6 : 2.4;
      font("bold");
      pdf.text(block.title.toUpperCase(), M.left, y + lineHeight() * 0.72);
      y += lineHeight() + (compact ? 0.4 : 0.8);
    } else if (block.kind === "gap") {
      y += block.mm;
    } else if (block.kind === "para") {
      paragraph(block.runs, M.left, W, { italic: block.italic, align: block.align, size: block.size });
      y += tight ? 0.8 : compact ? 1.2 : 1.8;
    } else if (block.kind === "list") {
      block.items.forEach((item, index) => {
        const mark = block.style === "alpha" ? `${String.fromCharCode(97 + index)}.` : `${index + 1}.`;
        room(lineHeight());
        font("normal");
        pdf.text(mark, M.left + 1, y + lineHeight() * 0.72);
        paragraph(item, M.left + 7, W - 7);
        y += 1.2;
      });
      y += 0.8;
    } else if (block.kind === "signatures") {
      const columns = block.columns === 1 ? 1 : 2;
      const gap = 12;
      const width = columns === 1 ? W / 2 : (W - gap) / 2;
      const x0 = columns === 1 ? (block.align === "left" ? M.left : block.align === "right" ? M.left + W / 2 : M.left + W / 4) : M.left;
      const ruledRows = framed && block.ruled;
      for (let start = 0; start < block.items.length; start += columns) {
        const row = block.items.slice(start, start + columns);
        const heights = row.map((item) => signature(item, 0, width, false));
        const tallest = Math.max(...heights);
        room(tallest + (ruledRows ? 1.5 : 0));
        const top = y;
        if (ruledRows) {
          // A rule across the frame above the row, and one between its two columns.
          rule(top);
          y += 1.5;
          if (columns === 2) {
            pdf.setLineWidth(0.26);
            pdf.line(M.left + width + gap / 2, top, M.left + width + gap / 2, top + 1.5 + tallest + 1);
          }
        }
        row.forEach((item, column) => signature(item, x0 + column * (width + gap), width, true));
        y += tallest + (compact ? 0.5 : 1);
      }
      y += compact ? 0.8 : 1.5;
    } else if (block.kind === "table") {
      table(block);
      y += compact ? 1.6 : 2;
    } else if (block.kind === "box") {
      const size = 9.5;
      const lh = size * PT * 1.3;
      font("normal", size);
      const lines = block.text.trim() ? (pdf.splitTextToSize(block.text.trim(), W - 3.6) as string[]) : [];
      const height = Math.max(block.mm, lineHeight() + 1 + lines.length * lh + 2.8);
      room(height);
      pdf.setLineWidth(0.26);
      pdf.rect(M.left, y, W, height);
      font("bold");
      pdf.text(block.title.toUpperCase(), M.left + 1.8, y + 1.4 + lineHeight() * 0.72);
      font("normal", size);
      let ly = y + 1.4 + lineHeight() + 1 + size * PT * 0.95;
      for (const text of lines) {
        pdf.text(text, M.left + 1.8, ly);
        ly += lh;
      }
      y += height + (compact ? 1.4 : 2);
    } else if (block.kind === "checks") {
      const columns = block.columns === 2 ? 2 : 1;
      const gap = 8;
      const columnWidth = columns === 2 ? (W - gap) / 2 : W;
      const size = 9.5;
      const lh = size * PT * 1.42;
      const style: Font = block.italic ? "italic" : "normal";
      for (let index = 0; index < block.items.length; index += columns) {
        const row = block.items.slice(index, index + columns);
        font(style, size);
        const wrapped = row.map((item) => pdf.splitTextToSize(item.text, columnWidth - 11) as string[]);
        const height = Math.max(...wrapped.map((lines) => lines.length)) * lh;
        room(height);
        row.forEach((item, column) => {
          const x = M.left + column * (columnWidth + gap);
          const baseline = y + lh * 0.72;
          pdf.setLineWidth(0.26);
          pdf.line(x, baseline + 0.8, x + 9, baseline + 0.8);
          if (item.on) drawCheck(x + 4.5, baseline - 1.2, 2.8);
          font(style, size);
          wrapped[column].forEach((text, line) => pdf.text(text, x + 10.5, baseline + line * lh));
        });
        y += height;
      }
      y += compact ? 1 : 1.6;
    }
  }

  closeFrame(Math.min(y + 1, PAGE.h - M.bottom));

  // Page numbers, only when there is more than one page.
  const pages = pdf.getNumberOfPages();
  if (pages > 1) {
    for (let page = 1; page <= pages; page += 1) {
      pdf.setPage(page);
      font("normal", 9);
      pdf.text(`Page ${page} of ${pages}`, PAGE.w / 2, PAGE.h - (framed ? 3 : 6), { align: "center" });
    }
  }
  pdf.setProperties({ title: meta.title, creator: "INTERNet" });
  pdf.save(`${fileName}.pdf`);
}

/** The seal from the sheet, on white, as a compact JPEG for the PDF. */
async function sealDataUrl(sheet: HTMLElement): Promise<string | null> {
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
    canvas.width = 360;
    canvas.height = 360;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, 360, 360);
    context.drawImage(image, 0, 0, 360, 360);
    return canvas.toDataURL("image/jpeg", 0.9);
  } catch {
    return null;
  }
}

