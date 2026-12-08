import type express from "express";
import type { Pool } from "pg";
import { currentScope, type Scope } from "../auth/scope";
import { buildQuery, buildWhere } from "../filters/build";
import { getExportJob, runFilterExport, type ExportFormat } from "../filters/export";
import { BadFilter, parseFilter } from "../filters/parse";
import { getRegistry, type FilterRegistry } from "../filters/registries";
import { annotateStaleSpec, evaluateSavedView, freezeSnapshotIds } from "../filters/views";
import { readPrivateFile } from "../services/privateFileStore";

/*
|--------------------------------------------------------------------------
| UNIFIED QUERY API & SCOPED OPTIONS (Plan C Task 3)
|--------------------------------------------------------------------------
|
|   GET /api/q/:registry?f=&sort=&page=&size=   -> { rows, total, page, size, asOf }
|   GET /api/q/:registry/count?f=               -> { total }
|   GET /api/q/:registry/options?dim=&f=        -> { values: [{ id, label, count }] }
|
| Every query enforces role permissions + Plan B scope (`currentScope()`).
| Admin receives 403 on all trainee/OJT registries (only `audit` is allowed).
|
*/

type AuthedReq = express.Request & { auth?: { role: string; id: string } };

const TRAINEE_REGISTRIES = new Set([
  "trainees",
  "supervisors",
  "companies",
  "documents",
  "attendance",
  "journals",
  "evaluations",
  "concerns",
  "site_visits",
]);

function canReadRegistry(role: string, registry: FilterRegistry): boolean {
  if (role === "admin") {
    return registry.name === "audit";
  }
  if (role === "coordinator" || role === "director") {
    return true;
  }
  if (role === "supervisor" || role === "student") {
    return ["trainees", "documents", "attendance", "journals", "evaluations"].includes(registry.name);
  }
  return false;
}

function effectiveScope(role: string, scope: Scope, registry: FilterRegistry): Scope {
  if (role === "admin" && registry.name === "audit") {
    return { kind: "grants", role: "admin", campuses: [], colleges: [], programs: [], sections: [], system: true };
  }
  return scope;
}

export function registerQueryRoutes(
  app: express.Express,
  deps: {
    pool: Pool;
    requireRole: (roles: ("coordinator" | "director" | "admin" | "supervisor" | "student")[]) => express.RequestHandler;
  }
): void {
  const { pool, requireRole } = deps;

  app.get("/api/q/:registry", requireRole(["coordinator", "director", "admin", "supervisor", "student"]), async (req, res, next) => {
    const auth = (req as AuthedReq).auth!;
    const registry = getRegistry(String(req.params.registry || ""));
    if (!registry) return res.status(404).json({ message: "Unknown query registry." });
    if (!canReadRegistry(auth.role, registry)) {
      return res.status(403).json({
        message: TRAINEE_REGISTRIES.has(registry.name)
          ? "You do not have permission to read these records."
          : "Access denied.",
      });
    }

    try {
      const fRaw = typeof req.query.f === "string" ? req.query.f : undefined;
      const sort = typeof req.query.sort === "string" ? req.query.sort : undefined;
      const page = req.query.page !== undefined ? Number(req.query.page) : 1;
      const size = req.query.size !== undefined ? Number(req.query.size) : 25;

      const spec = parseFilter(registry, fRaw);
      const scope = effectiveScope(auth.role, currentScope(), registry);
      const built = buildQuery(registry, spec, scope, { sort, page, size });

      const [rowsRes, countRes] = await Promise.all([
        pool.query(built.sql, built.values),
        pool.query<{ total: number }>(built.countSql, built.countValues),
      ]);

      let asOf: string | null = null;
      if (registry.asOfExpr && rowsRes.rows.length > 0 && rowsRes.rows[0].refreshed_at) {
        asOf = new Date(rowsRes.rows[0].refreshed_at).toISOString();
      } else {
        asOf = new Date().toISOString();
      }

      return res.json({
        rows: rowsRes.rows,
        total: Number(countRes.rows[0]?.total ?? 0),
        page: built.page,
        size: built.size,
        sort: built.sort,
        asOf,
      });
    } catch (error) {
      if (error instanceof BadFilter) {
        return res.status(400).json({ message: error.message });
      }
      return next(error);
    }
  });

  app.get("/api/q/:registry/count", requireRole(["coordinator", "director", "admin", "supervisor", "student"]), async (req, res, next) => {
    const auth = (req as AuthedReq).auth!;
    const registry = getRegistry(String(req.params.registry || ""));
    if (!registry) return res.status(404).json({ message: "Unknown query registry." });
    if (!canReadRegistry(auth.role, registry)) {
      return res.status(403).json({ message: "Access denied." });
    }

    try {
      const fRaw = typeof req.query.f === "string" ? req.query.f : undefined;
      const spec = parseFilter(registry, fRaw);
      const scope = effectiveScope(auth.role, currentScope(), registry);
      const built = buildQuery(registry, spec, scope, { page: 1, size: 1 });
      const countRes = await pool.query<{ total: number }>(built.countSql, built.countValues);
      return res.json({ total: Number(countRes.rows[0]?.total ?? 0) });
    } catch (error) {
      if (error instanceof BadFilter) {
        return res.status(400).json({ message: error.message });
      }
      return next(error);
    }
  });

  app.get("/api/q/:registry/options", requireRole(["coordinator", "director", "admin", "supervisor", "student"]), async (req, res, next) => {
    const auth = (req as AuthedReq).auth!;
    const registry = getRegistry(String(req.params.registry || ""));
    if (!registry) return res.status(404).json({ message: "Unknown query registry." });
    if (!canReadRegistry(auth.role, registry)) {
      return res.status(403).json({ message: "Access denied." });
    }

    try {
      const dimName = typeof req.query.dim === "string" ? req.query.dim.trim() : "";
      const dim = registry.dimensions[dimName];
      if (!dim) {
        throw new BadFilter(`Unknown dimension '${dimName}' for '${registry.name}'.`);
      }
      const fRaw = typeof req.query.f === "string" ? req.query.f : undefined;
      const spec = parseFilter(registry, fRaw);
      const scope = effectiveScope(auth.role, currentScope(), registry);
      const { whereSql, values } = buildWhere(registry, spec, scope);

      const labelExpr = dim.optionLabelExpr ?? `${dim.expr}::text`;
      const extraJoin = dim.optionJoin ?? "";
      const sql = `
        SELECT ${dim.expr} AS id, COALESCE(${labelExpr}, '') AS label, COUNT(*)::int AS count
        FROM ${registry.from} ${extraJoin}
        WHERE ${whereSql} AND ${dim.expr} IS NOT NULL
        GROUP BY 1, 2
        ORDER BY count DESC, label ASC
        LIMIT 200
      `;
      const found = await pool.query<{ id: unknown; label: string; count: number }>(sql, values);
      return res.json({ dim: dimName, values: found.rows });
    } catch (error) {
      if (error instanceof BadFilter) {
        return res.status(400).json({ message: error.message });
      }
      return next(error);
    }
  });

  // Plan C Task 4: unified CSV/XLSX export running the exact screen query without paging.
  app.post("/api/q/:registry/export", requireRole(["coordinator", "director", "admin", "supervisor", "student"]), async (req, res, next) => {
    const auth = (req as AuthedReq).auth!;
    const registry = getRegistry(String(req.params.registry || ""));
    if (!registry) return res.status(404).json({ message: "Unknown query registry." });
    if (!canReadRegistry(auth.role, registry)) {
      return res.status(403).json({ message: "Access denied." });
    }

    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const format = (typeof body.format === "string" ? body.format.toLowerCase() : "csv") as ExportFormat;
      if (format !== "csv" && format !== "xlsx") {
        return res.status(400).json({ message: "Export format must be 'csv' or 'xlsx'." });
      }
      const fRaw = typeof body.f === "string" || (body.f && typeof body.f === "object") ? (body.f as string) : undefined;
      const spec = parseFilter(registry, fRaw);
      const sort = typeof body.sort === "string" ? body.sort : undefined;
      const columns = Array.isArray(body.columns) ? body.columns.filter((c): c is string => typeof c === "string") : undefined;
      const scope = effectiveScope(auth.role, currentScope(), registry);

      const job = await runFilterExport(pool, {
        registry,
        spec,
        scope,
        format,
        columns,
        sort,
        actor: { role: auth.role, id: String(auth.id) },
      });

      if (job.state === "failed") {
        return res.status(500).json({ message: job.error || "Export failed." });
      }
      return res.status(201).json({
        jobId: job.id,
        state: job.state,
        rowCount: job.rowCount,
        filterDescription: job.filterDescription,
        downloadUrl: `/api/q/exports/${job.id}/download`,
      });
    } catch (error) {
      if (error instanceof BadFilter) {
        return res.status(400).json({ message: error.message });
      }
      return next(error);
    }
  });

  app.get("/api/q/exports/:id/download", requireRole(["coordinator", "director", "admin", "supervisor", "student"]), async (req, res, next) => {
    const auth = (req as AuthedReq).auth!;
    const job = getExportJob(String(req.params.id || ""));
    if (!job || job.state !== "completed" || !job.storedFileName) {
      return res.status(404).json({ message: "Export not found or expired." });
    }
    if (job.actorRole !== auth.role || job.actorId !== String(auth.id)) {
      return res.status(404).json({ message: "Export not found or expired." });
    }
    try {
      const file = await readPrivateFile(job.storedFileName);
      res.setHeader("Content-Type", job.contentType || "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${job.downloadName || "export"}"`);
      return res.status(200).send(file.buffer);
    } catch (error) {
      return next(error);
    }
  });

  /*
  |--------------------------------------------------------------------------
  | SAVED PRESETS & SEGMENTS (/api/filter-views — Plan C Task 5)
  |--------------------------------------------------------------------------
  */

  const viewVisible = (
    row: { coordinator_id: string; owner_role: string; shared_with: string; scope_campus_id: number | null; scope_college_id: number | null },
    auth: { role: string; id: string },
    scope: Scope
  ): boolean => {
    if (row.coordinator_id === String(auth.id) && row.owner_role === auth.role) return true;
    if (row.shared_with === "private") return false;
    if (scope.kind === "grants" && scope.system) return true;
    if (scope.kind === "grants") {
      if (row.shared_with === "campus" && (row.scope_campus_id === null || scope.campuses.includes(row.scope_campus_id))) return true;
      if (row.shared_with === "college" && (row.scope_college_id === null || scope.colleges.includes(row.scope_college_id))) return true;
    }
    return false;
  };

  app.get("/api/filter-views", requireRole(["coordinator", "director", "admin", "supervisor", "student"]), async (req, res, next) => {
    const auth = (req as AuthedReq).auth!;
    const regName = typeof req.query.registry === "string" ? req.query.registry.trim() : "";
    if (regName && !getRegistry(regName)) {
      return res.status(400).json({ message: `Unknown registry '${regName}'.` });
    }
    try {
      const scope = currentScope();
      const rows = (
        await pool.query(
          `SELECT id::int AS id, coordinator_id, owner_role, name, registry, spec, shared_with, kind,
                  snapshot_ids, scope_campus_id, scope_college_id, created_at
           FROM filter_views
           WHERE ($1 = '' OR registry = $1)
           ORDER BY LOWER(name) ASC`,
          [regName]
        )
      ).rows.filter((r) => viewVisible(r, auth, scope));

      const annotated = await Promise.all(
        rows.map(async (r) => {
          const reg = getRegistry(r.registry);
          if (!reg) return { ...r, staleCount: 0 };
          try {
            const parsed = parseFilter(reg, r.spec);
            const { spec, staleCount } = await annotateStaleSpec(pool, parsed);
            return { ...r, spec, staleCount };
          } catch {
            return { ...r, staleCount: 0 };
          }
        })
      );
      return res.json({ views: annotated });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/filter-views", requireRole(["coordinator", "director", "admin", "supervisor", "student"]), async (req, res, next) => {
    const auth = (req as AuthedReq).auth!;
    const body = (req.body || {}) as Record<string, unknown>;
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const regName = typeof body.registry === "string" ? body.registry.trim() : "trainees";
    const sharedWith = typeof body.sharedWith === "string" ? body.sharedWith.trim() : "private";
    const kind = typeof body.kind === "string" ? body.kind.trim() : "dynamic";

    if (!name || name.length > 60) {
      return res.status(400).json({ message: "Give the preset a name of 1 to 60 characters." });
    }
    const registry = getRegistry(regName);
    if (!registry) return res.status(400).json({ message: `Unknown registry '${regName}'.` });
    if (!canReadRegistry(auth.role, registry)) return res.status(403).json({ message: "Access denied." });
    if (!["private", "campus", "college"].includes(sharedWith)) {
      return res.status(400).json({ message: "sharedWith must be 'private', 'campus', or 'college'." });
    }
    if (!["dynamic", "snapshot"].includes(kind)) {
      return res.status(400).json({ message: "kind must be 'dynamic' or 'snapshot'." });
    }

    try {
      const spec = parseFilter(registry, body.spec as string | undefined);
      const scope = effectiveScope(auth.role, currentScope(), registry);
      const snapshotIds =
        kind === "snapshot" ? await freezeSnapshotIds(pool, registry, spec, scope) : [];
      const scopeCampusId =
        typeof body.scopeCampusId === "number"
          ? body.scopeCampusId
          : scope.kind === "grants" && scope.campuses.length === 1
            ? scope.campuses[0]
            : null;
      const scopeCollegeId =
        typeof body.scopeCollegeId === "number"
          ? body.scopeCollegeId
          : scope.kind === "grants" && scope.colleges.length === 1
            ? scope.colleges[0]
            : null;

      const inserted = await pool.query(
        `INSERT INTO filter_views (
           coordinator_id, owner_role, name, registry, spec, shared_with, kind,
           snapshot_ids, scope_campus_id, scope_college_id
         )
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10)
         RETURNING id::int AS id, name, registry, spec, shared_with, kind, snapshot_ids, created_at`,
        [
          String(auth.id),
          auth.role,
          name,
          regName,
          JSON.stringify(spec),
          sharedWith,
          kind,
          snapshotIds,
          scopeCampusId,
          scopeCollegeId,
        ]
      );
      return res.status(201).json({ view: inserted.rows[0] });
    } catch (error) {
      if (error instanceof BadFilter) return res.status(400).json({ message: error.message });
      if ((error as { code?: string }).code === "23505") {
        return res.status(409).json({ message: "You already have a saved view with that name." });
      }
      return next(error);
    }
  });

  app.get("/api/filter-views/:id/apply", requireRole(["coordinator", "director", "admin", "supervisor", "student"]), async (req, res, next) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ message: "Saved view not found." });
    const auth = (req as AuthedReq).auth!;
    try {
      const found = await pool.query(
        `SELECT id::int AS id, coordinator_id, owner_role, name, registry, spec, shared_with, kind,
                snapshot_ids, scope_campus_id, scope_college_id
         FROM filter_views WHERE id = $1`,
        [id]
      );
      if (found.rows.length === 0) return res.status(404).json({ message: "Saved view not found." });
      const row = found.rows[0];
      const scope = currentScope();
      if (!viewVisible(row, auth, scope)) return res.status(404).json({ message: "Saved view not found." });
      const registry = getRegistry(row.registry);
      if (!registry || !canReadRegistry(auth.role, registry)) return res.status(403).json({ message: "Access denied." });

      const page = req.query.page !== undefined ? Number(req.query.page) : 1;
      const size = req.query.size !== undefined ? Number(req.query.size) : 25;
      const sort = typeof req.query.sort === "string" ? req.query.sort : undefined;
      const evaluated = await evaluateSavedView(
        pool,
        registry,
        row,
        effectiveScope(auth.role, scope, registry),
        { page, size, sort }
      );
      return res.json({
        view: { ...row, spec: evaluated.annotatedSpec, staleCount: evaluated.staleCount },
        rows: evaluated.rows,
        total: evaluated.total,
        staleCount: evaluated.staleCount,
      });
    } catch (error) {
      if (error instanceof BadFilter) return res.status(400).json({ message: error.message });
      return next(error);
    }
  });

  app.put("/api/filter-views/:id", requireRole(["coordinator", "director", "admin", "supervisor", "student"]), async (req, res, next) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ message: "Saved view not found." });
    const auth = (req as AuthedReq).auth!;
    const body = (req.body || {}) as Record<string, unknown>;
    try {
      const found = await pool.query<{ registry: string }>(
        `SELECT registry FROM filter_views WHERE id = $1 AND coordinator_id = $2 AND owner_role = $3`,
        [id, String(auth.id), auth.role]
      );
      if (found.rows.length === 0) return res.status(404).json({ message: "Saved view not found." });
      const registry = getRegistry(found.rows[0].registry);
      if (!registry) return res.status(400).json({ message: "Invalid registry." });

      const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 60) : null;
      const spec = body.spec !== undefined ? parseFilter(registry, body.spec as string) : null;
      const sharedWith =
        typeof body.sharedWith === "string" && ["private", "campus", "college"].includes(body.sharedWith)
          ? body.sharedWith
          : null;

      const updated = await pool.query(
        `UPDATE filter_views
         SET name = COALESCE($2, name),
             spec = COALESCE($3::jsonb, spec),
             shared_with = COALESCE($4, shared_with)
         WHERE id = $1
         RETURNING id::int AS id, name, registry, spec, shared_with, kind, snapshot_ids`,
        [id, name, spec ? JSON.stringify(spec) : null, sharedWith]
      );
      return res.json({ view: updated.rows[0] });
    } catch (error) {
      if (error instanceof BadFilter) return res.status(400).json({ message: error.message });
      return next(error);
    }
  });

  app.delete("/api/filter-views/:id", requireRole(["coordinator", "director", "admin", "supervisor", "student"]), async (req, res, next) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ message: "Saved view not found." });
    const auth = (req as AuthedReq).auth!;
    try {
      const gone = await pool.query(
        `DELETE FROM filter_views WHERE id = $1 AND coordinator_id = $2 AND owner_role = $3 RETURNING id`,
        [id, String(auth.id), auth.role]
      );
      if (gone.rows.length === 0) return res.status(404).json({ message: "Saved view not found." });
      return res.json({ deleted: true });
    } catch (error) {
      return next(error);
    }
  });
}
