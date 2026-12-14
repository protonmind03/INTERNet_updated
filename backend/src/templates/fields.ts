import { unzipSync } from "fflate";
import { inspectDocx } from "./guard";
import { isPlainTag, sourceOf, type Field, type FieldSchema, type FieldType } from "../forms-core/sources";

// The placeholder parser (Plan A, Task 3; design A §5 step 6).
//
// parseFields(bytes) lists a template's {{placeholders}} as its field_schema: one
// entry per name, in document order, with a label (what the form prints beside it),
// a type, whether it is required and its source (forms-core/sources.ts); a source
// outside SOURCES is flagged unknownSource; a tag fillTemplate will not fill (raw XML
// {{@name}}, a delimiter change {{=[[ ]]=}}, any expression) is flagged unsupportedTag.
//
// The file must pass the upload guard first (inspectDocx). Its parts are then read
// here with a small reader that understands only what Word writes: elements, text,
// the five predefined entities and character references. A DOCTYPE or any other
// markup declaration is refused (the guard has refused it already), so no entity is
// ever expanded.

export type { Field, FieldSchema, FieldType } from "../forms-core/sources";

/** A paragraph's text and where it sits. */
export type Paragraph = {
  text: string;
  /** The innermost table cell holding it: [table, row, cell] indices, else null. */
  cell: { table: number; row: number; col: number } | null;
  /** Index of the top-level block it belongs to (a paragraph, or the table it is in). */
  block: number;
};

/** A top-level block of the body: a paragraph, or a table as rows of cell texts. */
export type Block = { kind: "p"; text: string } | { kind: "table"; rows: string[][] };

export type DocxContent = {
  /** Every paragraph of the body, in order, including those in tables. */
  paragraphs: Paragraph[];
  /** The body's top-level paragraphs and tables. */
  blocks: Block[];
  /** The text of the page headers, cells and paragraphs separated by a space. */
  headerText: string;
  /** Paragraphs of the headers and footers (placeholders there are fields too). */
  headerFooterParagraphs: Paragraph[];
};

class XmlError extends Error {}

const NAMED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
function decode(text: string): string {
  return text.replace(/&([^;&\s<]*);/g, (match, ref: string) => {
    if (ref in NAMED) return NAMED[ref];
    const code = /^#x[0-9a-f]+$/i.test(ref) ? parseInt(ref.slice(2), 16) : /^#\d+$/.test(ref) ? parseInt(ref.slice(1), 10) : NaN;
    if (!Number.isFinite(code) || code < 1 || code > 0x10ffff) throw new XmlError(`undefined entity ${match}`);
    return String.fromCodePoint(code);
  });
}

type Tag = { kind: "open" | "close" | "empty"; name: string } | { kind: "text"; text: string };

/** Start, end and empty tags and text, in order; comments and processing instructions skipped. */
function* tokens(xml: string): Generator<Tag> {
  let i = 0;
  while (i < xml.length) {
    const open = xml.indexOf("<", i);
    if (open < 0) {
      yield { kind: "text", text: decode(xml.slice(i)) };
      return;
    }
    if (open > i) yield { kind: "text", text: decode(xml.slice(i, open)) };
    if (xml.startsWith("<!--", open)) {
      const end = xml.indexOf("-->", open + 4);
      if (end < 0) throw new XmlError("an unclosed comment");
      i = end + 3;
    } else if (xml.startsWith("<![CDATA[", open)) {
      const end = xml.indexOf("]]>", open + 9);
      if (end < 0) throw new XmlError("an unclosed CDATA section");
      yield { kind: "text", text: xml.slice(open + 9, end) };
      i = end + 3;
    } else if (xml.startsWith("<?", open)) {
      const end = xml.indexOf("?>", open + 2);
      if (end < 0) throw new XmlError("an unclosed processing instruction");
      i = end + 2;
    } else if (xml.startsWith("<!", open)) {
      throw new XmlError("a markup declaration (DOCTYPE or ENTITY)");
    } else {
      // A tag; attribute values may hold '>' inside quotes.
      const match = /^<(\/?)([^\s/>]+)(?:[^>"']|"[^"]*"|'[^']*')*?(\/?)>/.exec(xml.slice(open, open + 65536));
      if (!match) throw new XmlError("a malformed tag");
      const [whole, slash, name, selfClosing] = match;
      yield { kind: slash ? "close" : selfClosing ? "empty" : "open", name };
      i = open + whole.length;
    }
  }
}

/** Paragraphs and top-level blocks of one part (document, header or footer). */
function readPart(xml: string, blocks: Block[] | null): Paragraph[] {
  const paragraphs: Paragraph[] = [];
  const open: { text: string[] }[] = [];
  // Tables, innermost last: each with its rows of cells, and the cell being read.
  const tables: { index: number; rows: string[][]; row: number; col: number; cellText: string[] }[] = [];
  let tableCount = 0;
  let inText = 0; // inside w:t
  let skip = 0; // inside mc:Fallback (a second copy of a text box) or w:delText
  let topTable: Block | null = null;

  for (const token of tokens(xml)) {
    if (token.kind === "text") {
      if (inText && !skip && open.length) open[open.length - 1].text.push(token.text);
      continue;
    }
    const { kind, name } = token;
    if (name === "mc:Fallback" || name === "w:delText") {
      if (kind === "open") skip++;
      else if (kind === "close") skip--;
      continue;
    }
    if (skip) continue;
    if (name === "w:t") {
      if (kind === "open") inText++;
      else if (kind === "close") inText--;
    } else if ((name === "w:tab" || name === "w:br" || name === "w:cr") && kind === "empty" && open.length) {
      open[open.length - 1].text.push(" ");
    } else if (name === "w:p") {
      if (kind === "open") open.push({ text: [] });
      const paragraph = kind === "empty" ? { text: [] } : kind === "close" ? open.pop() : null;
      if (paragraph) {
        const text = paragraph.text.join("");
        const table = tables[tables.length - 1];
        if (table) table.cellText.push(text);
        else if (blocks) blocks.push({ kind: "p", text });
        paragraphs.push({
          text,
          cell: table ? { table: table.index, row: table.row, col: table.col } : null,
          block: blocks ? (table ? blocks.length : blocks.length - 1) : -1,
        });
      }
    } else if (name === "w:tbl" && kind === "open") {
      tables.push({ index: tableCount++, rows: [], row: -1, col: -1, cellText: [] });
      if (tables.length === 1 && blocks) topTable = { kind: "table", rows: [] };
    } else if (name === "w:tbl" && kind === "close") {
      const table = tables.pop();
      if (!table) throw new XmlError("a table closed twice");
      if (tables.length) {
        // A nested table reads as text in its parent's cell.
        tables[tables.length - 1].cellText.push(table.rows.map((row) => row.join(" | ")).join(" / "));
      } else if (blocks && topTable) {
        (topTable as { kind: "table"; rows: string[][] }).rows = table.rows;
        blocks.push(topTable);
        topTable = null;
      }
    } else if (name === "w:tr" && kind === "open" && tables.length) {
      const table = tables[tables.length - 1];
      table.rows.push([]);
      table.row = table.rows.length - 1;
      table.col = -1;
    } else if (name === "w:tc" && kind === "open" && tables.length) {
      const table = tables[tables.length - 1];
      table.col++;
      table.cellText = [];
    } else if (name === "w:tc" && kind === "close" && tables.length) {
      const table = tables[tables.length - 1];
      table.rows[table.row]?.push(table.cellText.join("\n"));
    }
  }
  return paragraphs;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

/** The body, headers and footers of a .docx that passes the upload guard. Throws otherwise. */
export function readDocx(bytes: Uint8Array): DocxContent {
  const verdict = inspectDocx(bytes);
  if (!verdict.ok) throw new Error(`The file fails the template guard: ${verdict.reason} (${verdict.detail}).`);
  const wanted = (name: string) => name === "word/document.xml" || /^word\/(header|footer)\d*\.xml$/.test(name);
  const parts = unzipSync(bytes, { filter: (file) => wanted(file.name) });
  const text = (name: string) => decoder.decode(parts[name]);
  const byNumber = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
  try {
    const blocks: Block[] = [];
    const paragraphs = readPart(text("word/document.xml"), blocks);
    const headers = Object.keys(parts).filter((name) => /^word\/header\d*\.xml$/.test(name)).sort(byNumber);
    const footers = Object.keys(parts).filter((name) => /^word\/footer\d*\.xml$/.test(name)).sort(byNumber);
    const headerParagraphs = headers.flatMap((name) => readPart(text(name), null));
    const footerParagraphs = footers.flatMap((name) => readPart(text(name), null));
    return {
      paragraphs,
      blocks,
      headerText: headerParagraphs.map((p) => p.text).join(" ").replace(/\s+/g, " ").trim(),
      headerFooterParagraphs: [...headerParagraphs, ...footerParagraphs],
    };
  } catch (error) {
    if (error instanceof XmlError) throw new Error(`The file cannot be read: ${error.message}.`);
    throw error;
  }
}

// ---------------------------------------------------------------- fields

/** {{name}}, {{#loop}}, {{^loop}} (inverted), {{/loop}}. */
export const PLACEHOLDER = /\{\{\s*([#^/]?)\s*([^{}]*?)\s*\}\}/g;

/** "student.year_course" -> "Student year course"; "days[].date" -> "Days date". */
const words = (name: string) => {
  const text = name.replace(/\[\]/g, "").replace(/\.\d+\./g, " ").replace(/[._]+/g, " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** Printed words usable as a label: no placeholders, blank lines or trailing colons. */
function labelFrom(text: string): string {
  const cleaned = text
    .replace(PLACEHOLDER, " ")
    .replace(/_{2,}/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s:;,.\-–—]+|[\s:;,\-–—]+$/g, "")
    .trim();
  if (!/\p{L}.*\p{L}/u.test(cleaned)) return "";
  return cleaned.length > 80 ? cleaned.slice(cleaned.length - 80).replace(/^\S*\s/, "") : cleaned;
}

/** The label of a placeholder at `at` in paragraph `index`: its paragraph, else the cell to its left. */
function labelOf(paragraphs: Paragraph[], index: number, at: number, end: number): string {
  const paragraph = paragraphs[index];
  const before = paragraph.text.slice(0, at);
  const lastTag = before.lastIndexOf("}}");
  const own = labelFrom(lastTag >= 0 ? before.slice(lastTag + 2) : before);
  if (own) return own;
  const after = paragraph.text.slice(end);
  const nextTag = after.indexOf("{{");
  const following = labelFrom(nextTag >= 0 ? after.slice(0, nextTag) : after);
  if (following) return following;
  const cell = paragraph.cell;
  // A caption printed just below, else just above, in the same cell ("Surname" under the line).
  const sameCell = (p: Paragraph | undefined) =>
    p && cell && p.cell && p.cell.table === cell.table && p.cell.row === cell.row && p.cell.col === cell.col;
  for (const neighbour of [paragraphs[index + 1], paragraphs[index - 1]]) {
    if (!sameCell(neighbour) || neighbour.text.includes("{{")) continue;
    const caption = labelFrom(neighbour.text);
    if (caption && caption.length <= 60) return caption;
  }
  if (cell) {
    // The nearest cell to the left in the same row that prints words.
    for (let col = cell.col - 1; col >= 0; col--) {
      const left = paragraphs
        .filter((p) => p.cell && p.cell.table === cell.table && p.cell.row === cell.row && p.cell.col === col)
        .map((p) => labelFrom(p.text))
        .filter(Boolean)
        .join(" ");
      if (left) return labelFrom(left);
    }
  }
  return "";
}

const lastSegment = (name: string) => name.slice(name.lastIndexOf(".") + 1);

function typeOf(name: string, source: string): FieldType {
  const last = lastSegment(name);
  // Marks in a box: termination reasons, "would employ", 1-5 ratings (FM-13, FM-20).
  if (source === "input" && (/^terminated_(?!other_reason$)/.test(last) || /^employ_/.test(last) || /_[1-5]$/.test(last))) return "checkbox";
  if (last === "date" || last.endsWith("_date")) return "date";
  if (/^(hours|age)$|_hours$|^hours_|^points_|_grade$|^grade$/.test(last)) return "number";
  return "text";
}

/** Fields a form may leave blank: boxes, "other" reasons and open comments. */
const optional = (name: string, type: FieldType) =>
  type === "checkbox" || /other|concerns|problems|remarks|needs_improvement/.test(lastSegment(name));

/** Open sections, outermost first. An inverted one ({{^days}}: "when there are none") has no item to read. */
type Section = { tag: string; inverted: boolean };

function collect(paragraphs: Paragraph[], fields: Map<string, Field>, sections: Section[]): void {
  paragraphs.forEach((paragraph, index) => {
    for (const match of paragraph.text.matchAll(PLACEHOLDER)) {
      const [whole, mark, tag] = match;
      const at = match.index ?? 0;
      if (mark === "/") {
        const open = sections.map((s) => s.tag).lastIndexOf(tag);
        if (open >= 0) sections.splice(open);
        continue;
      }
      const loops = sections.filter((s) => !s.inverted).map((s) => s.tag);
      const unsupportedTag = !isPlainTag(tag);
      const { source, known } = sourceOf(tag, loops);
      const isLoop = mark === "#" || mark === "^";
      // A loop item's field is named by its loop: days[].date.
      const name = !isLoop && source.includes("[].") && !/\.\d+\./.test(tag) && known ? source : tag;
      if (!fields.has(name)) {
        const type: FieldType = isLoop ? "loop" : typeOf(name, source);
        fields.set(name, {
          name,
          label: (!isLoop && labelOf(paragraphs, index, at, at + whole.length)) || words(name),
          type,
          required: !optional(name, type),
          source,
          unknownSource: !known,
          unsupportedTag,
        });
      }
      if (isLoop) sections.push({ tag, inverted: mark === "^" });
    }
  });
}

/**
 * A value that prints the form's own blank line while it is empty is one field, not a loop:
 * {{#x}}{{x}}{{/x}}{{^x}}_____{{/x}} reads as {{x}}, and {{^x}}{{/x}} (around a line drawn as
 * a shape, shown only while x is empty) as nothing. docs/forms/repair_templates.py writes both.
 */
const BLANK_KEPT = /\{\{#\s*([\w.]+)\s*\}\}(\{\{\s*\1\s*\}\})\{\{\/\s*\1\s*\}\}\{\{\^\s*\1\s*\}\}(?:_+(?:, *_+)?)?\{\{\/\s*\1\s*\}\}/g;
const LINE_KEPT = /\{\{\^\s*([\w.]+)\s*\}\}\{\{\/\s*\1\s*\}\}/g;
export const unwrapBlanks = (text: string): string => text.replace(BLANK_KEPT, "$2").replace(LINE_KEPT, "");
const plain = (paragraphs: Paragraph[]): Paragraph[] => paragraphs.map((p) => ({ ...p, text: unwrapBlanks(p.text) }));

/** The field_schema of a template: each placeholder once, in document order (body, then headers and footers). */
export function parseFields(bytes: Uint8Array): FieldSchema {
  const content = readDocx(bytes);
  const fields = new Map<string, Field>();
  collect(plain(content.paragraphs), fields, []);
  collect(plain(content.headerFooterParagraphs), fields, []);
  return [...fields.values()];
}
