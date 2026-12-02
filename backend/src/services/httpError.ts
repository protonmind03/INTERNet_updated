/*
| Errors a person can act on. The global error handler (server.ts) shows the
| message of an error with a 4xx status and expose = true, and logs nothing for
| it; every other error is a fault on our side and answers with a code only.
*/
export type HttpError = Error & { status: number; expose: true };

export function httpError(status: number, message: string): HttpError {
  return Object.assign(new Error(message), { status, expose: true as const });
}

export class NotFound extends Error {
  status = 404;
  expose = true as const;
  constructor(message = "That was not found.") {
    super(message);
    this.name = "NotFound";
  }
}

export class Forbidden extends Error {
  status = 403;
  expose = true as const;
  constructor(message = "You do not have access to that.") {
    super(message);
    this.name = "Forbidden";
  }
}
