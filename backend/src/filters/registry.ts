import type { Scope } from "../auth/scope";

/*
|--------------------------------------------------------------------------
| UNIFIED FILTER REGISTRY DEFINITIONS (Plan C Task 2)
|--------------------------------------------------------------------------
|
| Every list, export, and announcement audience is backed by a registered
| filter definition. Dimensions explicitly declare their SQL expression,
| value type, and allowed operators so user input can NEVER inject SQL
| identifiers, unknown keys, or unescaped wildcards.
|
*/

export type FilterOp = "in" | "notIn" | "between" | "isEmpty" | "notEmpty" | "eq" | "text";

export type DimensionType = "string" | "number" | "boolean" | "date" | "text";

export type Dimension = {
  /** Trusted SQL expression (e.g. "tf.campus_id" or "tf.name"). Never user input. */
  expr: string;
  type: DimensionType;
  /** Allowed operators for this dimension. Defaults based on type if omitted. */
  ops?: readonly FilterOp[];
  /** For text search across multiple columns (e.g. ["tf.name", "tf.email", "tf.student_id"]). */
  textExprs?: readonly string[];
  /** Optional SQL expression for loading option labels in /options?dim=. */
  optionLabelExpr?: string;
  /** Optional SQL FROM/JOIN fragment for option labels. */
  optionJoin?: string;
  /** Human-readable label for describeSpec(). */
  label?: string;
};

export type ScopeFragment = {
  sql: string;
  values: unknown[];
};

export type FilterRegistry = {
  name: string;
  /** Permission resource name (from auth/permissions.ts) for /api/q/:registry. */
  resource: string;
  /** Primary key / row identifier expression (for deterministic tie-breaking). */
  idExpr: string;
  /** SELECT column list for list queries. */
  select: string;
  /** FROM clause including any required JOINs. */
  from: string;
  /** Always-applied scope predicate (Plan B). */
  scope: (scope: Scope, paramOffset: number) => ScopeFragment;
  dimensions: Record<string, Dimension>;
  sorts: Record<string, string>;
  defaultSort: string;
  /** Optional "as of" expression or metadata note. */
  asOfExpr?: string;
};

export type Clause = {
  dim: string;
  op: FilterOp;
  values?: unknown[];
  from?: string | number;
  to?: string | number;
};

export type FilterSpec = {
  all: Clause[];
  any: Clause[][];
  not: Clause[];
};

export const EMPTY_SPEC: FilterSpec = Object.freeze({ all: [], any: [], not: [] }) as unknown as FilterSpec;

export function defaultOpsFor(type: DimensionType): readonly FilterOp[] {
  switch (type) {
    case "text":
      return ["text", "eq", "isEmpty", "notEmpty"];
    case "number":
    case "date":
      return ["eq", "in", "notIn", "between", "isEmpty", "notEmpty"];
    case "boolean":
      return ["eq", "isEmpty", "notEmpty"];
    case "string":
    default:
      return ["eq", "in", "notIn", "text", "isEmpty", "notEmpty"];
  }
}

export function defineRegistry(def: FilterRegistry): FilterRegistry {
  if (!def.sorts[def.defaultSort]) {
    throw new Error(`Registry '${def.name}': defaultSort '${def.defaultSort}' is not in sorts.`);
  }
  return Object.freeze(def);
}
