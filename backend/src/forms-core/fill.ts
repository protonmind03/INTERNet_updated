// Fills a form's Word file with a trainee's data (Plan A, Task 3; design A §3).
//
// The same code runs in the browser (trainee forms, so they print offline from the
// cached .docx) and on the server (office reports). Bytes in, bytes out: Uint8Array,
// nothing Node-only. Only files that passed the upload guard (templates/guard.ts)
// are ever stored, so only those reach here.

import Docxtemplater from "docxtemplater";
import PizZip from "pizzip";

export type FillData = Record<string, unknown>;

/**
 * The template holds tags this code does not fill: raw XML ({{@name}} would put typed
 * text into the document as Word XML), or any other docxtemplater module tag.
 */
export class UnsupportedTagError extends Error {
  readonly tags: string[];
  constructor(tags: string[]) {
    super(`The form uses tags that cannot be filled: ${tags.join(", ")}. Only {{name}}, {{#list}}...{{/list}} and {{^list}}...{{/list}} are allowed.`);
    this.name = "UnsupportedTagError";
    this.tags = tags;
  }
}

type TagPart = Docxtemplater.DXT.Part;

/**
 * A docxtemplater module that only looks: it notes every tag owned by a module other
 * than plain values and loops (rawxml, or any other), as the file is compiled, so the
 * file is refused before anything is filled, whatever the data.
 */
function tagChecker(found: string[]): Docxtemplater.DXT.Module {
  const walk = (parts: TagPart[]) => {
    for (const part of parts) {
      if (part.type === "placeholder" && part.module != null && part.module !== "loop") {
        found.push(`{{${part.raw ?? part.value ?? ""}}}`);
      }
      if (part.subparsed) walk(part.subparsed);
      if (part.expanded) walk(part.expanded);
    }
  };
  return {
    name: "FormsCoreTagChecker",
    postparse(parsed: TagPart[]) {
      walk(parsed);
      return parsed;
    },
  };
}

const own = (value: unknown, key: string): boolean =>
  value !== null && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, key);

/**
 * Reads "student.name" or "weeks.0.tasks" from the data, one own property at a time:
 * nothing from a prototype ({{student.constructor}} is blank), and never a function.
 * Undefined sends docxtemplater on to the enclosing loop's scope, then the nullGetter.
 */
function parser(tag: string) {
  const path = tag.trim() === "." ? [] : tag.trim().split(".");
  return {
    get(scope: unknown): unknown {
      let value = scope;
      for (const key of path) {
        if (!own(value, key)) return undefined;
        value = (value as Record<string, unknown>)[key];
      }
      return typeof value === "function" ? undefined : value;
    },
  };
}

/**
 * The filled .docx. Missing values print blank; a loop over a missing list prints nothing.
 * Throws UnsupportedTagError for a raw-XML or other module tag (parseFields flags them).
 */
export function fillTemplate(bytes: Uint8Array, data: FillData): Uint8Array {
  const found: string[] = [];
  const doc = new Docxtemplater(new PizZip(bytes), {
    modules: [tagChecker(found)],
    delimiters: { start: "{{", end: "}}" },
    paragraphLoop: true,
    linebreaks: true,
    parser,
    nullGetter: () => "",
  });
  if (found.length) throw new UnsupportedTagError([...new Set(found)]);
  doc.render(data);
  return doc.getZip().generate({ type: "uint8array", compression: "DEFLATE" });
}
