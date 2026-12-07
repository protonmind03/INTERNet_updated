// Where a form's placeholders get their values (Plan A, Task 3; design A §5 step 6).
//
// Shared by the server and the PWA (my-pwa imports this folder as @forms-core), so it
// uses nothing Node-only and imports nothing outside this folder.
//
// A placeholder names its source: {{student.name}}, {{campus.ced_name}}, {{input.date}}
// (typed by the person filling the form), a numbered list item {{weeks.0.tasks}}, or,
// inside a loop {{#days}}...{{/days}}, a field of the loop's item ({{date}}).

/** The records a form may read, one field each ({{student.name}}). */
export const RECORD_SOURCES = ["student", "deployment", "company", "department", "supervisor", "campus", "term"] as const;
/** Lists: looped over ({{#days}}{{date}}{{/days}}) or read by number ({{weeks.0.tasks}}). */
export const LIST_SOURCES = ["weeks", "days"] as const;
/** Typed by the person filling the form: {{input.<name>}}. */
export const INPUT_SOURCE = "input";

/** Every allowed source root: student.*, deployment.*, company.*, department.*, supervisor.*, campus.*, term.*, weeks[], days[], input. */
export const SOURCES: ReadonlySet<string> = new Set<string>([...RECORD_SOURCES, ...LIST_SOURCES, INPUT_SOURCE]);

export type FieldType = "text" | "date" | "number" | "loop" | "checkbox";

export type Field = {
  /** The placeholder as filled: "student.name", "weeks.0.tasks", "input.date"; a loop's own name ("days"); a loop item's field "days[].date". */
  name: string;
  /** What the form prints beside it ("Name of Trainee"), else the name in words. */
  label: string;
  type: FieldType;
  required: boolean;
  /** "student.name", "input", "campus.ced_name", "weeks[].tasks", "days[]", "days[].date"... */
  source: string;
  /** The source is not one of SOURCES (or a loop item's field outside its loop). */
  unknownSource: boolean;
  /**
   * Not a plain value, loop or condition: raw XML ({{@name}}), a delimiter change
   * ({{=[[ ]]=}}) or any other module or expression tag. fillTemplate refuses such a file.
   */
  unsupportedTag: boolean;
};

export type FieldSchema = Field[];

const SEGMENT = /^(?:[A-Za-z_][A-Za-z0-9_]*|\d+)$/;

/** A tag fillTemplate fills: a dotted name ("student.name", "weeks.0.tasks"), nothing else. */
export const isPlainTag = (tag: string): boolean => tag.split(".").every((part) => SEGMENT.test(part));
const isRecord = (root: string) => (RECORD_SOURCES as readonly string[]).includes(root);
const isList = (root: string) => (LIST_SOURCES as readonly string[]).includes(root);

/**
 * The source a tag reads, and whether it is an allowed one. `loops` are the loops the
 * tag sits in, outermost first ({{#days}} makes ["days"]).
 */
export function sourceOf(tag: string, loops: readonly string[]): { source: string; known: boolean } {
  const parts = tag.split(".");
  if (!parts.every((part) => SEGMENT.test(part))) return { source: tag, known: false };
  const [root, ...rest] = parts;
  if (root === INPUT_SOURCE) return { source: INPUT_SOURCE, known: rest.length > 0 };
  if (isRecord(root)) return { source: tag, known: rest.length > 0 && rest.every((part) => !/^\d+$/.test(part)) };
  if (isList(root)) {
    if (rest.length === 0) return { source: `${root}[]`, known: true };
    // A numbered item: weeks.0.tasks.
    if (/^\d+$/.test(rest[0]) && rest.length > 1) return { source: `${root}[].${rest.slice(1).join(".")}`, known: true };
    return { source: tag, known: false };
  }
  // Inside a loop, a bare name is a field of the loop's item.
  const loop = loops[loops.length - 1];
  if (loop !== undefined && !/^\d/.test(root)) {
    const looped = sourceOf(loop, loops.slice(0, -1));
    if (looped.known && looped.source.endsWith("[]")) return { source: `${looped.source}.${tag}`, known: true };
    return { source: `${loop}[].${tag}`, known: false };
  }
  return { source: tag, known: false };
}
