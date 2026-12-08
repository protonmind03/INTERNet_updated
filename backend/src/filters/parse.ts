import { defaultOpsFor, EMPTY_SPEC, type Clause, type Dimension, type FilterOp, type FilterRegistry, type FilterSpec } from "./registry";

/*
|--------------------------------------------------------------------------
| FILTER PARSER & VALIDATOR (Plan C Task 2)
|--------------------------------------------------------------------------
|
| Parses either a base64url-encoded JSON string (`?f=`) or a pre-parsed
| FilterSpec object. Throws BadFilter (HTTP 400) on:
|   - malformed base64url / JSON
|   - unknown dimension or disallowed operator
|   - wrong value type
|   - more than 50 total clauses
|   - any text/string value longer than 200 characters (Review Focus #1)
|
*/

export const MAX_CLAUSES = 50;
export const MAX_VALUE_LENGTH = 200;
export const MAX_IN_VALUES = 200;

const ALL_OPS = new Set<FilterOp>(["in", "notIn", "between", "isEmpty", "notEmpty", "eq", "text"]);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

export class BadFilter extends Error {
  readonly status = 400;
  readonly expose = true;
  constructor(message: string) {
    super(message);
    this.name = "BadFilter";
  }
}

function coerceScalar(dimName: string, dim: Dimension, raw: unknown): string | number | boolean {
  if (dim.type === "number") {
    const num = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
    if (!Number.isFinite(num)) throw new BadFilter(`Filter '${dimName}' requires a numeric value.`);
    return num;
  }
  if (dim.type === "boolean") {
    if (typeof raw === "boolean") return raw;
    if (raw === "true") return true;
    if (raw === "false") return false;
    throw new BadFilter(`Filter '${dimName}' requires a boolean value.`);
  }
  if (dim.type === "date") {
    if (typeof raw !== "string" || raw.length > 40 || !ISO_DATE_RE.test(raw.trim())) {
      throw new BadFilter(`Filter '${dimName}' requires an ISO date (YYYY-MM-DD).`);
    }
    return raw.trim();
  }
  // string or text
  if (typeof raw !== "string") {
    throw new BadFilter(`Filter '${dimName}' requires a string value.`);
  }
  if (raw.length > MAX_VALUE_LENGTH) {
    throw new BadFilter(`Filter '${dimName}' value exceeds ${MAX_VALUE_LENGTH} characters.`);
  }
  return raw;
}

function parseClause(registry: FilterRegistry, raw: unknown): Clause {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new BadFilter("Each filter clause must be an object.");
  }
  const obj = raw as Record<string, unknown>;
  const dimName = typeof obj.dim === "string" ? obj.dim.trim() : "";
  const dim = registry.dimensions[dimName];
  if (!dim) {
    throw new BadFilter(`Unknown filter dimension '${dimName}'.`);
  }
  const op = obj.op as FilterOp;
  if (typeof op !== "string" || !ALL_OPS.has(op)) {
    throw new BadFilter(`Unknown filter operator '${String(obj.op)}'.`);
  }
  const allowed = dim.ops ?? defaultOpsFor(dim.type);
  if (!allowed.includes(op)) {
    throw new BadFilter(`Operator '${op}' is not allowed for '${dimName}'.`);
  }

  if (op === "isEmpty" || op === "notEmpty") {
    return { dim: dimName, op };
  }

  if (op === "between") {
    const hasFrom = obj.from !== undefined && obj.from !== null && obj.from !== "";
    const hasTo = obj.to !== undefined && obj.to !== null && obj.to !== "";
    if (!hasFrom && !hasTo) {
      throw new BadFilter(`Filter '${dimName}' between requires 'from' and/or 'to'.`);
    }
    const clause: Clause = { dim: dimName, op };
    if (hasFrom) clause.from = coerceScalar(dimName, dim, obj.from) as string | number;
    if (hasTo) clause.to = coerceScalar(dimName, dim, obj.to) as string | number;
    return clause;
  }

  if (op === "eq" || op === "text") {
    const rawVal = Array.isArray(obj.values) ? obj.values[0] : obj.values;
    if (rawVal === undefined || rawVal === null) {
      throw new BadFilter(`Filter '${dimName}' (${op}) requires a value.`);
    }
    const val = coerceScalar(dimName, dim, rawVal);
    return { dim: dimName, op, values: [val] };
  }

  // in | notIn
  if (!Array.isArray(obj.values) || obj.values.length === 0) {
    throw new BadFilter(`Filter '${dimName}' (${op}) requires a non-empty values array.`);
  }
  if (obj.values.length > MAX_IN_VALUES) {
    throw new BadFilter(`Filter '${dimName}' (${op}) accepts at most ${MAX_IN_VALUES} values.`);
  }
  const values = obj.values.map((v) => coerceScalar(dimName, dim, v));
  return { dim: dimName, op, values };
}

export function decodeBase64UrlSpec(raw: string): unknown {
  if (raw.length > 32_768) {
    throw new BadFilter("Filter parameter is too large.");
  }
  try {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      return JSON.parse(trimmed);
    }
    const base64 = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const json = Buffer.from(padded, "base64").toString("utf8");
    return JSON.parse(json);
  } catch {
    throw new BadFilter("Filter parameter could not be decoded.");
  }
}

export function encodeFilterSpec(spec: FilterSpec): string {
  return Buffer.from(JSON.stringify(spec), "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function parseFilter(registry: FilterRegistry, raw: string | FilterSpec | undefined | null): FilterSpec {
  if (raw === undefined || raw === null || raw === "") {
    return { all: [], any: [], not: [] };
  }
  const obj = typeof raw === "string" ? decodeBase64UrlSpec(raw) : raw;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new BadFilter("Filter specification must be an object.");
  }
  const data = obj as Record<string, unknown>;
  for (const key of Object.keys(data)) {
    if (!["all", "any", "not"].includes(key)) {
      throw new BadFilter(`Unknown filter spec key '${key}'.`);
    }
  }

  let totalClauses = 0;
  const checkLimit = () => {
    totalClauses += 1;
    if (totalClauses > MAX_CLAUSES) {
      throw new BadFilter(`Filter may contain at most ${MAX_CLAUSES} clauses.`);
    }
  };

  const allRaw = data.all ?? [];
  if (!Array.isArray(allRaw)) throw new BadFilter("'all' must be an array of clauses.");
  const all: Clause[] = allRaw.map((c) => {
    checkLimit();
    return parseClause(registry, c);
  });

  const anyRaw = data.any ?? [];
  if (!Array.isArray(anyRaw)) throw new BadFilter("'any' must be an array of clause groups.");
  const any: Clause[][] = anyRaw.map((group) => {
    if (!Array.isArray(group) || group.length === 0) {
      throw new BadFilter("Each group in 'any' must be a non-empty array of clauses.");
    }
    return group.map((c) => {
      checkLimit();
      return parseClause(registry, c);
    });
  });

  const notRaw = data.not ?? [];
  if (!Array.isArray(notRaw)) throw new BadFilter("'not' must be an array of clauses.");
  const not: Clause[] = notRaw.map((c) => {
    checkLimit();
    return parseClause(registry, c);
  });

  return all.length === 0 && any.length === 0 && not.length === 0 ? { ...EMPTY_SPEC, all: [], any: [], not: [] } : { all, any, not };
}
