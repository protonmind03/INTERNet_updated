import type express from "express";
import type { Pool } from "pg";
import { currentScope, type Scope } from "../auth/scope";
import { buildQuery, buildWhere } from "../filters/build";
import { getExportJob, runFilterExport, type ExportFormat } from "../filters/export";
import { BadFilter, parseFilter } from "../filters/parse";
import { getRegistry, type FilterRegistry } from "../filters/registries";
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
}
