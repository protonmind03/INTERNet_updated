import pino from "pino";

// Database errors carry the offending values in detail, where, hint and
// sometimes in the message itself (Key (email)=(x@y.com) ...). Only fields
// that identify the failure, never its data, are logged.
export function serializeError(err: any) {
  if (!err || typeof err !== "object") return { message: String(err) };
  // Only a real database error (SQLSTATE code plus a severity) is reduced to its code.
  const isPg = typeof err.code === "string" && /^[0-9A-Z]{5}$/.test(err.code) && "severity" in err;
  const message = isPg ? `pg error ${err.code}` : err.message;
  let stack = err.stack;
  if (isPg && typeof stack === "string") {
    // The stack's first lines repeat the original message.
    const frames = stack
      .split(/\r?\n/)
      .filter((line: string) => /^\s+at /.test(line));
    stack = [`${err.name || "Error"}: ${message}`, ...frames].join(String.fromCharCode(10));
  }
  const out: Record<string, unknown> = {
    type: err.constructor?.name ?? "Error",
    message,
    stack,
  };
  for (const key of ["code", "table", "constraint", "routine", "status"]) {
    if (err[key] !== undefined) out[key] = err[key];
  }
  return out;
}

// One JSON line per event on stdout. Secrets that could ride along inside a
// logged object are blanked before they are written.
export const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  serializers: { err: serializeError },
  redact: {
    paths: [
      "authorization",
      "cookie",
      "password",
      "token",
      "*.authorization",
      "*.cookie",
      "*.password",
      "*.token",
      "req.headers.authorization",
      "req.headers.cookie",
    ],
    censor: "[redacted]",
  },
});
