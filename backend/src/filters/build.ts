import type { Scope } from "../auth/scope";
import { BadFilter } from "./parse";
import type { Clause, FilterRegistry, FilterSpec } from "./registry";

/*
|--------------------------------------------------------------------------
| SCOPE-SAFE SQL BUILDER (Plan C Task 2)
|--------------------------------------------------------------------------
|
| Compiles a validated FilterSpec + caller Scope into parameterized SQL:
|   WHERE (<scope>) AND (<all>) AND (<each any-group OR'd>) AND NOT (<not>)
|
| - Every user value is a `$N` bind parameter (zero string interpolation).
| - `text` escapes `%`, `_`, and `\` for `ILIKE ... ESCAPE '\'` AND adds
|   `similarity(LOWER(expr), LOWER($N)) > 0.3` for typo tolerance when
|   the search term has >= 3 alphanumeric characters.
| - Page size is strictly capped at 100 (`BadFilter` 400 if > 100 or < 1).
|
*/

export const MAX_PAGE_SIZE = 100;

/** Escapes `%`, `_`, and `\` so user-supplied wildcards match literally in ILIKE (F-26, Review Focus #1). */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export type BuildOptions = {
  sort?: string;
  page?: number;
  size?: number;
  /** When true, omits LIMIT/OFFSET (used by streaming exports). */
  unpaged?: boolean;
};

export type BuiltQuery = {
  sql: string;
  countSql: string;
  values: unknown[];
  countValues: unknown[];
  page: number;
  size: number;
  sort: string;
};

function compileClause(
  registry: FilterRegistry,
  clause: Clause,
  values: unknown[]
): string {
  const dim = registry.dimensions[clause.dim];
  const expr = dim.expr;
  const push = (v: unknown): string => {
    values.push(v);
    return `$${values.length}`;
  };

  switch (clause.op) {
    case "isEmpty":
      return dim.type === "string" || dim.type === "text"
        ? `(${expr} IS NULL OR TRIM(${expr}::text) = '')`
        : `${expr} IS NULL`;

    case "notEmpty":
      return dim.type === "string" || dim.type === "text"
        ? `(${expr} IS NOT NULL AND TRIM(${expr}::text) <> '')`
        : `${expr} IS NOT NULL`;

    case "eq": {
      const p = push(clause.values![0]);
      return `${expr} = ${p}`;
    }

    case "in": {
      const placeholders = clause.values!.map((v) => push(v)).join(", ");
      return `${expr} IN (${placeholders})`;
    }

    case "notIn": {
      const placeholders = clause.values!.map((v) => push(v)).join(", ");
      return `(${expr} IS NULL OR ${expr} NOT IN (${placeholders}))`;
    }

    case "between": {
      const parts: string[] = [];
      if (clause.from !== undefined) {
        parts.push(`${expr} >= ${push(clause.from)}`);
      }
      if (clause.to !== undefined) {
        parts.push(`${expr} <= ${push(clause.to)}`);
      }
      return `(${parts.join(" AND ")})`;
    }

    case "text": {
      const raw = String(clause.values![0] ?? "");
      const likeParam = push(`%${escapeLike(raw)}%`);
      const cols = dim.textExprs && dim.textExprs.length > 0 ? dim.textExprs : [expr];
      // Enable trigram typo tolerance only when the input is a plain word (>= 3 alnum chars, no literal wildcard chars)
      // so literal `%`/`_` searches match strictly via escaped ILIKE (Review Focus #1).
      const useSimilarity = !/[%_\\]/.test(raw) && raw.replace(/[^a-zA-Z0-9]/g, "").length >= 3;
      const rawParam = useSimilarity ? push(raw.toLowerCase()) : null;
      const checks = cols.map((col) =>
        rawParam
          ? `(${col} ILIKE ${likeParam} ESCAPE '\\' OR similarity(LOWER(COALESCE(${col}, '')), ${rawParam}) > 0.3)`
          : `${col} ILIKE ${likeParam} ESCAPE '\\'`
      );
      return `(${checks.join(" OR ")})`;
    }
  }
}

export function buildWhere(
  registry: FilterRegistry,
  spec: FilterSpec,
  scope: Scope
): { whereSql: string; values: unknown[] } {
  const scopeFrag = registry.scope(scope, 0);
  const values: unknown[] = [...scopeFrag.values];
  const conditions: string[] = [`(${scopeFrag.sql})`];

  for (const clause of spec.all) {
    conditions.push(`(${compileClause(registry, clause, values)})`);
  }

  for (const group of spec.any) {
    const orParts = group.map((c) => `(${compileClause(registry, c, values)})`);
    conditions.push(`(${orParts.join(" OR ")})`);
  }

  for (const clause of spec.not) {
    conditions.push(`NOT COALESCE((${compileClause(registry, clause, values)}), FALSE)`);
  }

  return { whereSql: conditions.join(" AND "), values };
}

export function buildQuery(
  registry: FilterRegistry,
  spec: FilterSpec,
  scope: Scope,
  opts: BuildOptions = {}
): BuiltQuery {
  const page = opts.page ?? 1;
  const size = opts.size ?? 25;
  if (!Number.isInteger(page) || page < 1 || page > 10_000) {
    throw new BadFilter("Page must be an integer >= 1.");
  }
  if (!Number.isInteger(size) || size < 1 || size > MAX_PAGE_SIZE) {
    throw new BadFilter(`Page size must be between 1 and ${MAX_PAGE_SIZE}.`);
  }
  const sortKey = opts.sort && opts.sort.trim() ? opts.sort.trim() : registry.defaultSort;
  const orderBy = registry.sorts[sortKey];
  if (!orderBy) {
    throw new BadFilter(`Unknown sort '${sortKey}' for '${registry.name}'.`);
  }

  const { whereSql, values } = buildWhere(registry, spec, scope);
  const countValues = [...values];
  const countSql = `SELECT COUNT(*)::int AS total FROM ${registry.from} WHERE ${whereSql}`;

  let sql: string;
  if (opts.unpaged) {
    sql = `SELECT ${registry.select} FROM ${registry.from} WHERE ${whereSql} ORDER BY ${orderBy}, ${registry.idExpr} ASC`;
  } else {
    const offset = (page - 1) * size;
    const limitParam = `$${values.length + 1}`;
    const offsetParam = `$${values.length + 2}`;
    values.push(size, offset);
    sql = `SELECT ${registry.select} FROM ${registry.from} WHERE ${whereSql} ORDER BY ${orderBy}, ${registry.idExpr} ASC LIMIT ${limitParam} OFFSET ${offsetParam}`;
  }

  return { sql, countSql, values, countValues, page, size, sort: sortKey };
}

/** Human-readable description of active filters (for export headers and UI). */
export function describeSpec(registry: FilterRegistry, spec: FilterSpec): string {
  const fmt = (c: Clause): string => {
    const label = registry.dimensions[c.dim]?.label ?? c.dim;
    if (c.op === "isEmpty") return `${label} is empty`;
    if (c.op === "notEmpty") return `${label} is set`;
    if (c.op === "between") return `${label} between ${c.from ?? "…"} and ${c.to ?? "…"}`;
    return `${label} ${c.op} ${(c.values ?? []).join(", ")}`;
  };
  const parts: string[] = [];
  for (const c of spec.all) parts.push(fmt(c));
  for (const g of spec.any) parts.push(`(${g.map(fmt).join(" OR ")})`);
  for (const c of spec.not) parts.push(`NOT (${fmt(c)})`);
  return parts.length > 0 ? parts.join(" · ") : "All records";
}
