import type { Pool } from "pg";
import type { Scope } from "../auth/scope";
import { buildQuery, buildWhere } from "./build";
import { parseFilter } from "./parse";
import type { Clause, FilterRegistry, FilterSpec } from "./registry";

/*
|--------------------------------------------------------------------------
| SAVED PRESETS & SEGMENTS (Plan C Task 5)
|--------------------------------------------------------------------------
|
| - Shared views (`shared_with = 'campus' | 'college'`) are ALWAYS
|   evaluated in the VIEWER's Plan B scope, never the author's (Review Focus #4).
| - Snapshots (`kind = 'snapshot'`) freeze matching IDs at save time and
|   re-intersect them with the viewer's scope on load so they never widen scope.
| - Stale dimension references (e.g., a deleted department) are flagged
|   `stale: true` on the clause instead of returning 400 (Review Focus #2).
|
*/

/**
 * Whether a saved view may be listed for this reader: their own, or one shared
 * with a campus or college inside their scope. Used by /api/filter-views and the
 * messaging composer, so the two never disagree.
 */
export function savedViewVisible(
  row: { coordinator_id: string; owner_role: string; shared_with: string; scope_campus_id: number | null; scope_college_id: number | null },
  auth: { role: string; id: string },
  scope: Scope
): boolean {
  if (row.coordinator_id === String(auth.id) && row.owner_role === auth.role) return true;
  if (row.shared_with === "private") return false;
  if (scope.kind === "grants" && scope.system) return true;
  if (scope.kind === "grants") {
    if (row.shared_with === "campus" && (row.scope_campus_id === null || scope.campuses.includes(row.scope_campus_id))) return true;
    if (row.shared_with === "college" && (row.scope_college_id === null || scope.colleges.includes(row.scope_college_id))) return true;
  }
  return false;
}

export type AnnotatedClause = Clause & { stale?: boolean };
export type AnnotatedSpec = {
  all: AnnotatedClause[];
  any: AnnotatedClause[][];
  not: AnnotatedClause[];
};

const ENTITY_TABLES: Record<string, { table: string; col: string }> = {
  campus_id: { table: "campuses", col: "id" },
  college_id: { table: "colleges", col: "id" },
  program_id: { table: "programs", col: "id" },
  block_id: { table: "blocks", col: "id" },
  term_id: { table: "terms", col: "id" },
  company_id: { table: "companies", col: "id" },
  branch_id: { table: "branches", col: "id" },
  department_id: { table: "departments", col: "id" },
};

async function checkClauseStale(pool: Pick<Pool, "query">, clause: Clause): Promise<boolean> {
  const ref = ENTITY_TABLES[clause.dim];
  if (!ref || !Array.isArray(clause.values) || clause.values.length === 0) return false;
  const ids = clause.values.map((v) => Number(v)).filter((n) => Number.isInteger(n));
  if (ids.length === 0) return false;
  const found = await pool.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM ${ref.table} WHERE ${ref.col} = ANY($1::int[])`,
    [ids]
  );
  return Number(found.rows[0]?.cnt ?? 0) < new Set(ids).size;
}

export async function annotateStaleSpec(
  pool: Pick<Pool, "query">,
  spec: FilterSpec
): Promise<{ spec: AnnotatedSpec; staleCount: number }> {
  let staleCount = 0;
  const annotate = async (c: Clause): Promise<AnnotatedClause> => {
    const stale = await checkClauseStale(pool, c);
    if (stale) staleCount += 1;
    return stale ? { ...c, stale: true } : { ...c };
  };

  const all = await Promise.all(spec.all.map(annotate));
  const any = await Promise.all(spec.any.map((g) => Promise.all(g.map(annotate))));
  const not = await Promise.all(spec.not.map(annotate));
  return { spec: { all, any, not }, staleCount };
}

/** Strips stale clauses before executing SQL so a deleted department doesn't break or empty the screen unexpectedly, while flagging it to the UI. */
function stripStale(spec: AnnotatedSpec): FilterSpec {
  return {
    all: spec.all.filter((c) => !c.stale),
    any: spec.any
      .map((g) => g.filter((c) => !c.stale))
      .filter((g) => g.length > 0),
    not: spec.not.filter((c) => !c.stale),
  };
}

export async function freezeSnapshotIds(
  pool: Pick<Pool, "query">,
  registry: FilterRegistry,
  spec: FilterSpec,
  authorScope: Scope
): Promise<string[]> {
  const { whereSql, values } = buildWhere(registry, spec, authorScope);
  const res = await pool.query<{ id: string }>(
    `SELECT ${registry.idExpr}::text AS id FROM ${registry.from} WHERE ${whereSql} ORDER BY ${registry.idExpr} ASC LIMIT 10000`,
    values
  );
  return res.rows.map((r) => String(r.id));
}

export async function evaluateSavedView(
  pool: Pick<Pool, "query">,
  registry: FilterRegistry,
  view: {
    id: number;
    name: string;
    registry: string;
    kind: "dynamic" | "snapshot";
    spec: FilterSpec;
    snapshot_ids: string[];
  },
  viewerScope: Scope,
  opts: { page?: number; size?: number; sort?: string } = {}
): Promise<{
  annotatedSpec: AnnotatedSpec;
  staleCount: number;
  rows: Record<string, unknown>[];
  total: number;
}> {
  const parsed = parseFilter(registry, view.spec);
  const { spec: annotatedSpec, staleCount } = await annotateStaleSpec(pool, parsed);

  if (view.kind === "snapshot") {
    const ids = Array.isArray(view.snapshot_ids) ? view.snapshot_ids : [];
    if (ids.length === 0) {
      return { annotatedSpec, staleCount, rows: [], total: 0 };
    }
    const scopeFrag = registry.scope(viewerScope, 0);
    const idsParam = `$${scopeFrag.values.length + 1}`;
    const whereSql = `(${scopeFrag.sql}) AND ${registry.idExpr}::text = ANY(${idsParam}::text[])`;
    const baseValues = [...scopeFrag.values, ids];

    const page = opts.page ?? 1;
    const size = Math.min(Math.max(opts.size ?? 25, 1), 100);
    const sortKey = opts.sort && registry.sorts[opts.sort] ? opts.sort : registry.defaultSort;
    const orderBy = registry.sorts[sortKey];
    const limitParam = `$${baseValues.length + 1}`;
    const offsetParam = `$${baseValues.length + 2}`;

    const [rowsRes, countRes] = await Promise.all([
      pool.query<Record<string, unknown>>(
        `SELECT ${registry.select} FROM ${registry.from} WHERE ${whereSql} ORDER BY ${orderBy}, ${registry.idExpr} ASC LIMIT ${limitParam} OFFSET ${offsetParam}`,
        [...baseValues, size, (page - 1) * size]
      ),
      pool.query<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM ${registry.from} WHERE ${whereSql}`,
        baseValues
      ),
    ]);
    return {
      annotatedSpec,
      staleCount,
      rows: rowsRes.rows,
      total: Number(countRes.rows[0]?.total ?? 0),
    };
  }

  // Dynamic view: re-evaluated strictly in viewerScope; stale clauses stripped & flagged.
  const activeSpec = stripStale(annotatedSpec);
  const built = buildQuery(registry, activeSpec, viewerScope, opts);
  const [rowsRes, countRes] = await Promise.all([
    pool.query<Record<string, unknown>>(built.sql, built.values),
    pool.query<{ total: number }>(built.countSql, built.countValues),
  ]);
  return {
    annotatedSpec,
    staleCount,
    rows: rowsRes.rows,
    total: Number(countRes.rows[0]?.total ?? 0),
  };
}
