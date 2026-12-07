// Fills a form's Word file with a trainee's data (Plan A, Task 3; design A §3).
//
// The same code runs in the browser (trainee forms, so they print offline from the
// cached .docx) and on the server (office reports). Bytes in, bytes out: Uint8Array,
// nothing Node-only. Only files that passed the upload guard (templates/guard.ts)
// are ever stored, so only those reach here.

import Docxtemplater from "docxtemplater";
import PizZip from "pizzip";

export type FillData = Record<string, unknown>;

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

/** The filled .docx. Missing values print blank; a loop over a missing list prints nothing. */
export function fillTemplate(bytes: Uint8Array, data: FillData): Uint8Array {
  const doc = new Docxtemplater(new PizZip(bytes), {
    delimiters: { start: "{{", end: "}}" },
    paragraphLoop: true,
    linebreaks: true,
    parser,
    nullGetter: () => "",
  });
  doc.render(data);
  return doc.getZip().generate({ type: "uint8array", compression: "DEFLATE" });
}
