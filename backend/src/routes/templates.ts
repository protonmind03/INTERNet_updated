import type express from "express";
import multer from "multer";
import type { Pool } from "pg";
import { currentScope } from "../auth/scope";
import { createRateLimiter } from "../services/clientErrors";
import { GUARD_LIMITS } from "../templates/guard";
import {
  approveVersion,
  diffVersion,
  editVersion,
  findVersion,
  listPendingVersions,
  listTemplates,
  listVersions,
  previewVersion,
  rejectVersion,
  rollback,
  scheduleVersion,
  submitVersion,
  TemplateError,
  uploadVersion,
  versionFile,
  versionView,
  type Ctx,
} from "../templates/lifecycle";
import { acknowledge, acknowledgements, myNotices } from "../templates/notify";
import { RENDER_RATE_PER_MINUTE, renderFile, renderView, requestRender } from "../templates/pdf";
import { logOutput, publishedVersion } from "../templates/pinning";
import { tryEnqueue } from "../jobs/queue";
import { purgePreview, restoreFromBackup, searchBackups, setDefaultRetention, setTemplateSettings, templateSettings } from "../templates/retention";

/*
|--------------------------------------------------------------------------
| FORM TEMPLATES (Plan A, Task 4; design A §9)
|--------------------------------------------------------------------------
|
|   GET  /api/templates                              the library, with each version in force   everyone signed in
|   GET  /api/templates/:code/versions               history                                   admin, Director, coordinator
|   POST /api/templates/:code/versions               upload a .docx -> draft (multipart "file", version?, change_summary)   admin
|   POST /api/templates/:code/versions/:v/edit       text and field changes -> a new draft     admin
|   GET  /api/templates/:code/versions/:v/diff       the change report (?against=<version>)    admin, Director
|   GET  /api/templates/:code/versions/:v/preview    filled with the sample trainee: HTML, or ?format=docx   admin, Director
|   POST /api/templates/:code/versions/:v/submit     draft -> awaiting approval               admin
|   POST /api/templates/:code/versions/:v/approve    typed "PUBLISH <code> v<v>" + reason     Director (admin fallback, D-03)
|   POST /api/templates/:code/versions/:v/reject     back to draft, with a reason             Director (admin fallback)
|   POST /api/templates/:code/versions/:v/schedule   approve for a date, or a new date        Director (admin fallback)
|   POST /api/templates/:code/versions/:v/rollback   publish this archived version again (+ mappings)   Director (admin fallback)
|   GET  /api/templates/:code/versions/:v/file       the .docx                                scope and status checked
|   POST /api/templates/:code/versions/:v/restore    from its backup: {as: draft|archived, reason}   admin
|   GET  /api/templates/backups?code=&version=       the backup manifest                      admin
|   GET  /api/templates/purge-preview                what the next purge would remove or keep (dry run)   admin
|   GET  /api/templates/settings                     retention, legal holds, backup store set? admin
|   PUT  /api/templates/settings                     {retention_days, reason?}                admin
|   PUT  /api/templates/:code/settings               {retention_days?, legal_hold?, reason?}  admin
|   POST /api/templates/:code/versions/:v/acknowledge      "I have read this", for themself   coordinator, instructor
|   GET  /api/templates/:code/versions/:v/acknowledgements who was told, who has not acknowledged   admin, Director
|   GET  /api/templates/notices                      the new versions they have not acknowledged   coordinator, instructor
|   GET  /api/templates/:code/published              the version in force to fill, or null; ?version=<id>: a pinned one   everyone signed in (scope checked)
|   POST /api/templates/:code/versions/:v/outputs    a form filled from it: {format, id?}      student (their own; 60 a minute)
|   POST /api/forms/render                           {code, version_id, data, student_id?} -> a PDF render (200 done, 202 queued, 503 PDF_OFF)   student (their own; 20 a minute); supervisor/coordinator: FM-AA-INT-13 of a trainee in scope
|   GET  /api/forms/render/:id                       its state                                the trainee, or staff who see them (FM-AA-INT-13)
|   GET  /api/forms/render/:id/file                  the PDF, once made                       the trainee, or staff who see them (FM-AA-INT-13)
|
| Task 8: the PDF of a filled form is made on the server by Gotenberg
| (templates/pdf.ts, job forms.render_pdf); without GOTENBERG_URL the app
| makes its own PDF, as before (ruling Q1).
|
| Task 7: the app fills a form from the version in force (templates/pinning.ts), or
| from the version a submission is pinned to; with none it prints with its own
| generator. Every submission is pinned by migration 101.
|
| Task 6: every publish writes down which faculty to tell; the job templates.notify
| (templates/notify.ts) tells them and reminds them. onPublished (server.ts) starts
| that job at once rather than at its next 5-minute run.
|
| Retention, purge and restore (Task 5) are in templates/retention.ts and the
| encrypted backup in templates/backup.ts. A shorter retention, or lifting a
| legal hold, needs a reason (400 without one); every change is audited.
|
| The rules (who approves, what blocks a publish) are in templates/lifecycle.ts,
| which writes every transition's audit row in the transition's own transaction.
| Coordinators and instructors see a template only when it is for every campus
| or for a campus their grants cover.
|
*/

type Authed = express.Request & { auth?: { role: string; id: string; activeRole?: string } };
type RouteRole = "student" | "supervisor" | "coordinator" | "instructor" | "director" | "admin";
type Dependencies = {
  pool: Pool;
  requireRole: (roles: RouteRole | RouteRole[]) => express.RequestHandler;
  /** Called after a request put a version in force (server.ts: start templates.notify now). */
  onPublished?: () => void;
};

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

// One file, in memory, no bigger than the guard allows (it is read whole by the guard anyway).
const docxUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: GUARD_LIMITS.maxFileBytes, files: 1, fields: 10 } });

/** The request's actor and scope. */
function contextOf(pool: Pool, req: express.Request): Ctx {
  const auth = (req as Authed).auth!;
  const scoped = auth.role === "coordinator" || auth.role === "director";
  return { db: pool, actor: { role: auth.role, id: auth.id, acting: auth.activeRole }, scope: scoped ? currentScope() : undefined };
}

/** A refusal with its code and details; anything else goes to the global handler. */
function answerError(res: express.Response, next: express.NextFunction, error: unknown) {
  if (error instanceof TemplateError) return res.status(error.status).json({ message: error.message, code: error.code, ...error.details });
  return next(error);
}

const param = (req: express.Request, name: string) => String(req.params[name] ?? "");

export function registerTemplateRoutes(app: express.Express, deps: Dependencies): void {
  const { pool, requireRole } = deps;
  // A trainee's output log, per account: the app sends what it kept offline in one go
  // (at most 50), so this is well above any real use and stops a script (review M3).
  const outputAllowed = createRateLimiter(60, 60_000);
  // PDFs made on the server, per account (Task 8): a few a day in real use.
  const renderAllowed = createRateLimiter(RENDER_RATE_PER_MINUTE, 60_000);
  /** The render's job, one waiting per render; a queue that is down never fails the request. */
  const sendRender = (id: number) => tryEnqueue("forms.render_pdf", { id }, { singletonKey: String(id) });
  /** The faculty are told without waiting for the job's next run; a failure here never fails the request. */
  const published = (row: { status: string }) => {
    if (row.status === "published") {
      try {
        deps.onPublished?.();
      } catch {
        // The job's own schedule picks it up.
      }
    }
  };
  // Each route names its roles inline: the route sweep (test/apiShared.cjs readRoutes) reads them there.

  /** The version named by the route, as the actor's context sees it. */
  const versionId = async (req: express.Request) => (await findVersion(pool, param(req, "code"), param(req, "v"))).id;

  app.get("/api/templates", requireRole(["student", "supervisor", "coordinator", "instructor", "director", "admin"]), async (req, res, next) => {
    try {
      const ctx = contextOf(pool, req);
      const templates = await listTemplates(ctx);
      if (req.query.include === "pending") {
        return res.json({ templates, pending_versions: await listPendingVersions(ctx) });
      }
      return res.json({ templates });
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.get("/api/templates/notices", requireRole(["coordinator", "instructor"]), async (req, res, next) => {
    try {
      return res.json({ notices: await myNotices(contextOf(pool, req)) });
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.get("/api/templates/backups", requireRole(["admin"]), async (req, res, next) => {
    try {
      return res.json({ backups: await searchBackups(contextOf(pool, req), { code: req.query.code, version: req.query.version }) });
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.get("/api/templates/purge-preview", requireRole(["admin"]), async (req, res, next) => {
    try {
      return res.json(await purgePreview(contextOf(pool, req)));
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.get("/api/templates/settings", requireRole(["admin"]), async (req, res, next) => {
    try {
      return res.json(await templateSettings(contextOf(pool, req)));
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.put("/api/templates/settings", requireRole(["admin"]), async (req, res, next) => {
    try {
      return res.json(await setDefaultRetention(contextOf(pool, req), { retentionDays: req.body?.retention_days, reason: req.body?.reason }));
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.put("/api/templates/:code/settings", requireRole(["admin"]), async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      return res.json(
        await setTemplateSettings(contextOf(pool, req), param(req, "code"), {
          retentionDays: body.retention_days,
          legalHold: body.legal_hold,
          reason: body.reason,
          has: { retention: "retention_days" in body, hold: "legal_hold" in body },
        })
      );
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.get("/api/templates/:code/versions", requireRole(["admin", "director", "coordinator"]), async (req, res, next) => {
    try {
      return res.json(await listVersions(contextOf(pool, req), param(req, "code")));
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.post("/api/templates/:code/versions", requireRole(["admin"]), (req, res, next) => {
    docxUpload.single("file")(req, res, async (uploadError?: unknown) => {
      try {
        if (uploadError instanceof multer.MulterError) {
          if (uploadError.code === "LIMIT_FILE_SIZE") {
            return res.status(422).json({ message: "The file is larger than 10 MB.", code: "REJECTED", reason: "too_large" });
          }
          return res.status(400).json({ message: "The file could not be uploaded. Send one .docx as \"file\".", code: "BAD_UPLOAD" });
        }
        if (uploadError) return next(uploadError);
        const file = req.file;
        if (!file) return res.status(400).json({ message: "Choose the .docx file of the form.", code: "NO_FILE" });
        // Design A §5 step 1: the name must end in .docx. It is then discarded (stored under a random key).
        if (!/\.docx$/i.test(file.originalname || "")) {
          return res.status(422).json({ message: "Only a Word .docx file is accepted.", code: "REJECTED", reason: "not_docx" });
        }
        const bytes = new Uint8Array(file.buffer.buffer, file.buffer.byteOffset, file.buffer.byteLength);
        const row = await uploadVersion(contextOf(pool, req), param(req, "code"), bytes, {
          version: req.body?.version,
          changeSummary: req.body?.change_summary,
        });
        return res.status(201).json({ version: versionView(row) });
      } catch (error) {
        return answerError(res, next, error);
      }
    });
  });

  app.post("/api/templates/:code/versions/:v/edit", requireRole(["admin"]), async (req, res, next) => {
    try {
      const row = await editVersion(
        contextOf(pool, req),
        param(req, "code"),
        param(req, "v"),
        { schemaPatch: req.body?.schema_patch, textPatches: req.body?.text_patches },
        req.body?.change_summary
      );
      return res.status(201).json({ version: versionView(row) });
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.get("/api/templates/:code/versions/:v/diff", requireRole(["admin", "director"]), async (req, res, next) => {
    try {
      const against = typeof req.query.against === "string" && req.query.against ? req.query.against : undefined;
      return res.json(await diffVersion(contextOf(pool, req), await versionId(req), against));
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.get("/api/templates/:code/versions/:v/preview", requireRole(["admin", "director"]), async (req, res, next) => {
    try {
      const preview = await previewVersion(contextOf(pool, req), await versionId(req));
      if (req.query.format === "docx") {
        res.setHeader("Content-Type", DOCX);
        res.attachment(`${param(req, "code")} v${param(req, "v")} sample.docx`);
        return res.send(Buffer.from(preview.docx));
      }
      return res.json({ html: preview.html, unknown_sources: preview.unknownSources, sample: true });
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.post("/api/templates/:code/versions/:v/submit", requireRole(["admin"]), async (req, res, next) => {
    try {
      const row = await submitVersion(contextOf(pool, req), await versionId(req), {
        effectiveAt: req.body?.effective_at,
        mappings: req.body?.mappings,
      });
      return res.json({ version: versionView(row) });
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.post("/api/templates/:code/versions/:v/approve", requireRole(["director", "admin"]), async (req, res, next) => {
    try {
      const row = await approveVersion(contextOf(pool, req), await versionId(req), {
        confirmText: req.body?.confirm_text,
        reason: req.body?.reason,
        effectiveAt: req.body?.effective_at,
      });
      published(row);
      return res.json({ version: versionView(row) });
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.post("/api/templates/:code/versions/:v/reject", requireRole(["director", "admin"]), async (req, res, next) => {
    try {
      const row = await rejectVersion(contextOf(pool, req), await versionId(req), req.body?.reason);
      return res.json({ version: versionView(row) });
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.post("/api/templates/:code/versions/:v/schedule", requireRole(["director", "admin"]), async (req, res, next) => {
    try {
      const row = await scheduleVersion(contextOf(pool, req), await versionId(req), {
        confirmText: req.body?.confirm_text,
        reason: req.body?.reason,
        effectiveAt: req.body?.effective_at,
      });
      published(row);
      return res.json({ version: versionView(row) });
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.post("/api/templates/:code/versions/:v/rollback", requireRole(["director", "admin"]), async (req, res, next) => {
    try {
      const row = await rollback(contextOf(pool, req), param(req, "code"), {
        toVersionId: await versionId(req),
        reason: req.body?.reason,
        confirmText: req.body?.confirm_text,
        // Fields the version in force has and the target lacks, mapped like a submission's.
        mappings: req.body?.mappings ?? req.body?.fieldMappings,
      });
      published(row);
      return res.json({ version: versionView(row) });
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.post("/api/templates/:code/versions/:v/restore", requireRole(["admin"]), async (req, res, next) => {
    try {
      const as = req.body?.as;
      const row = await restoreFromBackup(contextOf(pool, req), await versionId(req), as, req.body?.reason);
      return res.status(as === "draft" ? 201 : 200).json({ version: versionView(row) });
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.post("/api/templates/:code/versions/:v/acknowledge", requireRole(["coordinator", "instructor"]), async (req, res, next) => {
    try {
      const answer = await acknowledge(contextOf(pool, req), param(req, "code"), param(req, "v"));
      return res.status(answer.already ? 200 : 201).json(answer);
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.get("/api/templates/:code/versions/:v/acknowledgements", requireRole(["admin", "director"]), async (req, res, next) => {
    try {
      return res.json(await acknowledgements(contextOf(pool, req), param(req, "code"), param(req, "v")));
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.get("/api/templates/:code/published", requireRole(["student", "supervisor", "coordinator", "instructor", "director", "admin"]), async (req, res, next) => {
    try {
      // No version in force is an answer, not an error: the app prints with its own generator.
      const pinned = typeof req.query.version === "string" ? req.query.version : undefined;
      return res.json({ version: await publishedVersion(contextOf(pool, req), param(req, "code"), pinned) });
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.post("/api/templates/:code/versions/:v/outputs", requireRole(["student"]), async (req, res, next) => {
    try {
      const ctx = contextOf(pool, req);
      if (!outputAllowed(`${ctx.actor.role}:${ctx.actor.id}`)) {
        return res.status(429).json({ message: "Too many at once. They are kept and sent later.", code: "TOO_MANY" });
      }
      const { output, created } = await logOutput(ctx, param(req, "code"), param(req, "v"), req.body?.format, req.body?.id);
      return res.status(created ? 201 : 200).json({ output });
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  // Task 8: an exact PDF of a trainee's filled form (templates/pdf.ts).
  app.post("/api/forms/render", requireRole(["student", "supervisor", "coordinator"]), async (req, res, next) => {
    try {
      const ctx = contextOf(pool, req);
      if (!renderAllowed(`${ctx.actor.role}:${ctx.actor.id}`)) {
        return res.status(429).json({ message: "Too many PDFs at once. Try again in a minute.", code: "TOO_MANY" });
      }
      const { render, cached } = await requestRender(ctx, req.body ?? {}, sendRender);
      return res.status(render.status === "done" ? 200 : 202).json({ render, cached });
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.get("/api/forms/render/:id", requireRole(["student", "supervisor", "coordinator"]), async (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "private, no-store");
      return res.json({ render: await renderView(contextOf(pool, req), param(req, "id"), sendRender) });
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.get("/api/forms/render/:id/file", requireRole(["student", "supervisor", "coordinator"]), async (req, res, next) => {
    try {
      const { bytes, fileName } = await renderFile(contextOf(pool, req), param(req, "id"));
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Cache-Control", "private, no-store");
      res.attachment(fileName);
      return res.send(bytes);
    } catch (error) {
      return answerError(res, next, error);
    }
  });

  app.get("/api/templates/:code/versions/:v/file", requireRole(["student", "supervisor", "coordinator", "instructor", "director", "admin"]), async (req, res, next) => {
    try {
      const { bytes, fileName } = await versionFile(contextOf(pool, req), param(req, "code"), param(req, "v"));
      res.setHeader("Content-Type", DOCX);
      res.setHeader("Cache-Control", "private, no-store");
      res.attachment(fileName);
      return res.send(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    } catch (error) {
      return answerError(res, next, error);
    }
  });
}
