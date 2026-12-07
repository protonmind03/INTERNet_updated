import { PLACEHOLDER, readDocx, type Block, type FieldSchema } from "./fields";

// The structural diff between two versions of a form (Plan A, Task 3; design A §5 step 7),
// shown to the approver as a readable change report (describeDiff).
//
// Fields: added, removed, or renamed. A removed and an added field are one renamed
// field only when they sit at the same position (the same index, or just after the
// same field) and either
//   - the form prints the same label beside them, a label no other field of either
//     version has ("high" confidence), or
//   - their names are within 3 edits (Levenshtein) ("medium").
// Names that differ only in a number (weeks.1.tasks / weeks.2.tasks, aligned_1 /
// aligned_2) are never paired: those are different fields of a numbered set.
// A rename is a claim for a person to confirm, not a fact: the publish step (Task 4)
// treats every fieldsRenamed[].from as removed until a field mapping confirms it.
// Wording: paragraphs and tables that differ, compared in order (longest common
// subsequence) with every placeholder read as a blank, so a renamed or moved field
// alone is not a wording change.
// Page header: the form code, revision number and revision date.

export type Version = { bytes: Uint8Array; schema: FieldSchema };

export type Rename = { from: string; to: string; confidence: "high" | "medium" };

export type HeaderFacts = { code: string | null; revision: string | null; date: string | null };

export type DiffReport = {
  fieldsAdded: string[];
  fieldsRemoved: string[];
  fieldsRenamed: Rename[];
  paragraphsChanged: number;
  tablesChanged: number;
  header: { codeChanged: boolean; revisionChanged: boolean; dateChanged: boolean };
  /** What the page headers say, for the report. */
  headerBefore: HeaderFacts;
  headerAfter: HeaderFacts;
};

export function levenshtein(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

const labelKey = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();
/** How many fields print each label. */
const labelCounts = (schema: FieldSchema) => {
  const counts = new Map<string, number>();
  for (const f of schema) counts.set(labelKey(f.label), (counts.get(labelKey(f.label)) ?? 0) + 1);
  return counts;
};
/** weeks.1.tasks and weeks.2.tasks, aligned_1 and aligned_2: one numbered set, different fields. */
const differOnlyByNumber = (a: string, b: string) => a.replace(/\d+/g, "#") === b.replace(/\d+/g, "#");

function renames(prev: FieldSchema, next: FieldSchema): Rename[] {
  const prevNames = new Set(prev.map((f) => f.name));
  const nextNames = new Set(next.map((f) => f.name));
  const prevLabels = labelCounts(prev);
  const nextLabels = labelCounts(next);
  const candidates: { from: string; to: string; score: number; distance: number }[] = [];
  prev.forEach((before, i) => {
    if (nextNames.has(before.name)) return;
    next.forEach((after, j) => {
      if (prevNames.has(after.name) || (before.type === "loop") !== (after.type === "loop")) return;
      if (differOnlyByNumber(before.name, after.name)) return;
      // Same position: the same index, or the same field just before it.
      const samePosition = i === j || (i > 0 && j > 0 && prev[i - 1].name === next[j - 1].name);
      if (!samePosition) return;
      const distance = levenshtein(before.name, after.name);
      const key = labelKey(before.label);
      const byLabel = key === labelKey(after.label) && prevLabels.get(key) === 1 && nextLabels.get(key) === 1;
      if (byLabel || distance <= 3) candidates.push({ from: before.name, to: after.name, score: byLabel ? 2 : 1, distance });
    });
  });
  candidates.sort((a, b) => b.score - a.score || a.distance - b.distance);
  const used = new Set<string>();
  const result: Rename[] = [];
  for (const c of candidates) {
    if (used.has(`from:${c.from}`) || used.has(`to:${c.to}`)) continue;
    used.add(`from:${c.from}`);
    used.add(`to:${c.to}`);
    result.push({ from: c.from, to: c.to, confidence: c.score === 2 ? "high" : "medium" });
  }
  // In document order of the new version.
  const order = new Map(next.map((f, i) => [f.name, i]));
  return result.sort((a, b) => (order.get(a.to) ?? 0) - (order.get(b.to) ?? 0));
}

/** How many items of a and b are not in their longest common subsequence: the larger side. */
function changedCount(a: string[], b: string[]): number {
  if (a.length * b.length > 25_000_000) {
    // Far larger than any form: count by multiset instead.
    const counts = new Map<string, number>();
    for (const x of a) counts.set(x, (counts.get(x) ?? 0) + 1);
    let common = 0;
    for (const x of b) {
      const n = counts.get(x) ?? 0;
      if (n > 0) {
        common++;
        counts.set(x, n - 1);
      }
    }
    return Math.max(a.length, b.length) - common;
  }
  let row = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    const next = new Uint32Array(b.length + 1);
    for (let j = 1; j <= b.length; j++) next[j] = a[i - 1] === b[j - 1] ? row[j - 1] + 1 : Math.max(row[j], next[j - 1]);
    row = next;
  }
  return Math.max(a.length, b.length) - row[b.length];
}

const blank = (text: string) => text.replace(PLACEHOLDER, "{{}}").replace(/\s+/g, " ").trim();
const blockTexts = (blocks: Block[], kind: Block["kind"]) =>
  blocks
    .filter((b) => b.kind === kind)
    .map((b) => (b.kind === "p" ? blank(b.text) : b.rows.map((row) => row.map(blank).join(" | ")).join("\n")));

const MONTH = String.raw`(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?`;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY_MONTH_YEAR = new RegExp(String.raw`\b(\d{1,2})[-\s./]+${MONTH}[-\s.,/]+(\d{4})\b`, "i");
const MONTH_DAY_YEAR = new RegExp(String.raw`\b${MONTH}\s+(\d{1,2}),?\s+(\d{4})\b`, "i");
const ISO_DATE = /\b(\d{4})-(\d{2})-(\d{2})\b/;

/** "14-Oct-2024", "14 October 2024", "October 14, 2024" or "2024-10-14", as 2024-10-14. */
function headerDate(text: string): string | null {
  const iso = (year: string, month: number, day: string) => `${year}-${String(month).padStart(2, "0")}-${day.padStart(2, "0")}`;
  const month = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
  let m = DAY_MONTH_YEAR.exec(text);
  if (m) return iso(m[3], month(m[2]), m[1]);
  m = MONTH_DAY_YEAR.exec(text);
  if (m) return iso(m[3], month(m[1]), m[2]);
  m = ISO_DATE.exec(text);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/** The form code, revision number ("Rev. 01", "Revision No.: 2" give "1", "2") and revision date (ISO). */
export function headerFacts(headerText: string): HeaderFacts {
  const revision = /\bRev(?:ision)?\.?\s*(?:No\.?)?\s*:?\s*(\d+)/i.exec(headerText)?.[1];
  return {
    code: headerText.match(/FM-[A-Z]{2}-[A-Z]{2,}-\d+[a-z]?/i)?.[0] ?? null,
    revision: revision === undefined ? null : String(Number(revision)),
    date: headerDate(headerText),
  };
}

/** The change report between the version in force (prev) and a new one (next). */
export function diffVersions(prev: Version, next: Version): DiffReport {
  const before = readDocx(prev.bytes);
  const after = readDocx(next.bytes);
  const fieldsRenamed = renames(prev.schema, next.schema);
  const renamedFrom = new Set(fieldsRenamed.map((r) => r.from));
  const renamedTo = new Set(fieldsRenamed.map((r) => r.to));
  const prevNames = new Set(prev.schema.map((f) => f.name));
  const nextNames = new Set(next.schema.map((f) => f.name));
  const headerBefore = headerFacts(before.headerText);
  const headerAfter = headerFacts(after.headerText);
  return {
    fieldsAdded: next.schema.filter((f) => !prevNames.has(f.name) && !renamedTo.has(f.name)).map((f) => f.name),
    fieldsRemoved: prev.schema.filter((f) => !nextNames.has(f.name) && !renamedFrom.has(f.name)).map((f) => f.name),
    fieldsRenamed,
    paragraphsChanged: changedCount(blockTexts(before.blocks, "p"), blockTexts(after.blocks, "p")),
    tablesChanged: changedCount(blockTexts(before.blocks, "table"), blockTexts(after.blocks, "table")),
    header: {
      codeChanged: headerBefore.code !== headerAfter.code,
      revisionChanged: headerBefore.revision !== headerAfter.revision,
      dateChanged: headerBefore.date !== headerAfter.date,
    },
    headerBefore,
    headerAfter,
  };
}

const list = (names: string[]) => names.map((n) => `{{${n}}}`).join(", ");
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const shown = (value: string | null) => value ?? "(none)";

/** The report in plain sentences, one per change. */
export function describeDiff(report: DiffReport): string[] {
  const lines: string[] = [];
  if (report.fieldsAdded.length) lines.push(`New ${report.fieldsAdded.length === 1 ? "field" : "fields"}: ${list(report.fieldsAdded)}.`);
  if (report.fieldsRemoved.length) lines.push(`Removed ${report.fieldsRemoved.length === 1 ? "field" : "fields"}: ${list(report.fieldsRemoved)}.`);
  for (const r of report.fieldsRenamed) {
    lines.push(`{{${r.from}}} is now {{${r.to}}} (${r.confidence === "high" ? "same place and label" : "likely the same field"}).`);
  }
  if (report.paragraphsChanged) lines.push(`${plural(report.paragraphsChanged, "paragraph", "paragraphs")} reworded, added or removed.`);
  if (report.tablesChanged) lines.push(`${plural(report.tablesChanged, "table", "tables")} changed.`);
  const { headerBefore: b, headerAfter: a } = report;
  if (report.header.codeChanged) lines.push(`Form code: ${shown(b.code)} to ${shown(a.code)}.`);
  if (report.header.revisionChanged) lines.push(`Revision: ${shown(b.revision)} to ${shown(a.revision)}.`);
  if (report.header.dateChanged) lines.push(`Revision date: ${shown(b.date)} to ${shown(a.date)}.`);
  return lines.length ? lines : ["No changes to fields, wording, tables or the page header."];
}
