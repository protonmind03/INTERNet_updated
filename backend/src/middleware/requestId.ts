import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { logger } from "../services/logger";

const VALID_REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;

declare module "express-serve-static-core" {
  interface Request {
    id: string;
  }
}

// Gives every request a reference code: the caller's x-request-id when it is
// well formed, otherwise a fresh UUID. It is echoed on the response so a
// person reporting a problem can quote it and the log line can be found.
export function requestId(req: Request, res: Response, next: NextFunction) {
  const incoming = req.get("x-request-id");
  const id = incoming && VALID_REQUEST_ID.test(incoming) ? incoming : randomUUID();
  req.id = id;
  res.setHeader("x-request-id", id);
  res.locals.log = logger.child({ reqId: id });
  next();
}
