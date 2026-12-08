import { randomUUID } from "node:crypto";
import type express from "express";
import multer from "multer";
import type { Pool } from "pg";
import { currentScope } from "../auth/scope";
import { enqueue, queueStarted } from "../jobs/queue";
import {
  commitImportBatch,
  createImportDryRun,
  isImportKind,
  MAX_IMPORT_FILE_BYTES,
  undoImportBatch,
} from "../ops/imports";

/*
|--------------------------------------------------------------------------
| BULK IMPORT ROUTES (Plan D Task 8)
|--------------------------------------------------------------------------
|
|   GET  /api/imports            recent batches (admin: all; others: own)
|   GET  /api/imports/:id        batch details + row errors
|   POST /api/imports            CSV/XLSX upload (<= 5 MB, <= 5,000 rows) -> dry run
|   POST /api/imports/:id/commit enqueue imports.commit job
|   POST /api/imports/:id/undo   undo committed batch (409 if blocking rows)
|
*/

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMPORT_FILE_BYTES },
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type AuthedReq = express.Request & { auth?: { role: string; id: string } };

export function registerImportRoutes(
  app: express.Express,
  deps: {
    pool: Pool;
    requireRole: (roles: ("coordinator" | "director" | "admin")[]) => express.RequestHandler;
  }
): void {
  const { pool, requireRole } = deps;

  app.get("/api/imports", requireRole(["coordinator", "director", "admin"]), async (req, res) => {
    try {
      const auth = (req as AuthedReq).auth!;
      const rows =
        auth.role === "admin"
          ? await pool.query(
              `SELECT id, kind, file_name, status, rows_total, rows_ok, rows_failed,
                      created_by_role, created_by_id, created_at, committed_at, undone_at, error_summary
               FROM import_batches
               ORDER BY created_at DESC
               LIMIT 50`
            )
          : await pool.query(
              `SELECT id, kind, file_name, status, rows_total, rows_ok, rows_failed,
                      created_by_role, created_by_id, created_at, committed_at, undone_at, error_summary
               FROM import_batches
               WHERE created_by_role = $1 AND created_by_id = $2
               ORDER BY created_at DESC
               LIMIT 50`,
              [auth.role, String(auth.id)]
            );
      return res.json({ batches: rows.rows });
    } catch (error) {
      console.error("LIST IMPORT BATCHES ERROR:", error);
      return res.status(500).json({ message: "Failed to load import batches." });
    }
  });

  app.get("/api/imports/:id", requireRole(["coordinator", "director", "admin"]), async (req, res) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return res.status(404).json({ message: "Import batch not found." });
    try {
      const auth = (req as AuthedReq).auth!;
      const found = await pool.query(
        `SELECT id, kind, file_name, status, rows_total, rows_ok, rows_failed,
                created_by_role, created_by_id, created_at, committed_at, undone_at, error_summary
         FROM import_batches WHERE id = $1`,
        [id]
      );
      if (found.rows.length === 0) return res.status(404).json({ message: "Import batch not found." });
      const batch = found.rows[0];
      if (auth.role !== "admin" && (batch.created_by_role !== auth.role || batch.created_by_id !== String(auth.id))) {
        return res.status(404).json({ message: "Import batch not found." });
      }
      const errs = await pool.query<{ row_no: number; error_field: string | null; error: string }>(
        `SELECT row_no, error_field, error
         FROM import_batch_rows
         WHERE batch_id = $1 AND action = 'error'
         ORDER BY row_no ASC
         LIMIT 200`,
        [id]
      );
      return res.json({
        batch,
        errors: errs.rows.map((e) => ({ row: e.row_no, field: e.error_field || "", message: e.error })),
      });
    } catch (error) {
      console.error("GET IMPORT BATCH ERROR:", error);
      return res.status(500).json({ message: "Failed to load import batch." });
    }
  });

  app.post("/api/imports", requireRole(["coordinator", "director", "admin"]), (req, res, next) => {
    upload.single("file")(req, res, async (uploadErr?: unknown) => {
      if (uploadErr) {
        const code = (uploadErr as { code?: string }).code;
        if (code === "LIMIT_FILE_SIZE") {
          return res.status(413).json({ message: "Import file must be 5 MB or smaller." });
        }
        return res.status(400).json({ message: "Could not read the uploaded file." });
      }
      try {
        const auth = (req as AuthedReq).auth!;
        const kind = req.body?.kind;
        if (!isImportKind(kind)) {
          return res.status(400).json({ message: "Choose a valid import kind: students, supervisors, companies, or deployments." });
        }
        const file = req.file;
        if (!file || !file.buffer || file.buffer.length === 0) {
          return res.status(400).json({ message: "Upload a CSV or Excel (.xlsx) file." });
        }
        const rawKey = typeof req.body?.idempotencyKey === "string" ? req.body.idempotencyKey.trim() : "";
        const idempotencyKey = rawKey ? rawKey.slice(0, 128) : randomUUID();

        const result = await createImportDryRun(pool, {
          kind,
          fileName: file.originalname || "import.csv",
          buffer: file.buffer,
          idempotencyKey,
          actor: { role: auth.role, id: String(auth.id) },
          scope: currentScope(),
        });
        return res.status(200).json(result);
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status && status >= 400 && status < 500) {
          return res.status(status).json({ message: (error as Error).message });
        }
        return next(error);
      }
    });
  });

  app.post("/api/imports/:id/commit", requireRole(["coordinator", "director", "admin"]), async (req, res) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return res.status(404).json({ message: "Import batch not found." });
    try {
      const auth = (req as AuthedReq).auth!;
      const found = await pool.query<{
        id: string;
        status: string;
        rows_ok: number;
        created_by_role: string;
        created_by_id: string;
      }>(`SELECT id, status, rows_ok, created_by_role, created_by_id FROM import_batches WHERE id = $1`, [id]);
      if (found.rows.length === 0) return res.status(404).json({ message: "Import batch not found." });
      const batch = found.rows[0];
      if (auth.role !== "admin" && (batch.created_by_role !== auth.role || batch.created_by_id !== String(auth.id))) {
        return res.status(404).json({ message: "Import batch not found." });
      }
      if (batch.status === "committed") {
        return res.status(200).json({ batchId: id, status: "committed" });
      }
      if (batch.status !== "dry_run") {
        return res.status(409).json({ message: `Batch is already '${batch.status}'.` });
      }
      if (batch.rows_ok === 0) {
        return res.status(400).json({ message: "This dry run has no valid rows to commit." });
      }

      await pool.query(`UPDATE import_batches SET status = 'committing' WHERE id = $1`, [id]);
      if (queueStarted()) {
        await enqueue("imports.commit", { batchId: id }, { singletonKey: id });
        return res.status(202).json({ batchId: id, status: "committing" });
      }
      const result = await commitImportBatch(pool, id);
      return res.status(200).json({ batchId: id, ...result });
    } catch (error) {
      console.error("COMMIT IMPORT BATCH ERROR:", error);
      return res.status(500).json({ message: "Failed to commit import batch." });
    }
  });

  app.post("/api/imports/:id/undo", requireRole(["coordinator", "director", "admin"]), async (req, res) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return res.status(404).json({ message: "Import batch not found." });
    try {
      const auth = (req as AuthedReq).auth!;
      const found = await pool.query<{ created_by_role: string; created_by_id: string }>(
        `SELECT created_by_role, created_by_id FROM import_batches WHERE id = $1`,
        [id]
      );
      if (found.rows.length === 0) return res.status(404).json({ message: "Import batch not found." });
      if (auth.role !== "admin" && (found.rows[0].created_by_role !== auth.role || found.rows[0].created_by_id !== String(auth.id))) {
        return res.status(404).json({ message: "Import batch not found." });
      }
      const result = await undoImportBatch(pool, id, { role: auth.role, id: String(auth.id) });
      if (!result.ok) {
        return res.status(result.status).json({
          message: result.message,
          ...(result.blockingRows ? { blockingRows: result.blockingRows } : {}),
        });
      }
      return res.status(200).json({ batchId: id, status: "undone", undoneRows: result.undoneRows });
    } catch (error) {
      console.error("UNDO IMPORT BATCH ERROR:", error);
      return res.status(500).json({ message: "Failed to undo import batch." });
    }
  });
}
