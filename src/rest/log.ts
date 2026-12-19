import { DrizzleQueryError } from "drizzle-orm";

const MAX_CAUSE_DEPTH = 5;

export interface LoggedError {
  type: string;
  message: string;
  stack: string;
  [key: string]: unknown;
}

/**
 * The `err` serializer of the daemon's logger. drizzle-orm wraps a failed
 * query in an error whose message and `params` list every bound value: note
 * bodies, emails, credential hashes. The log line keeps the statement and the
 * driver's own error (code, constraint) and leaves the values out.
 */
export function serializeError(err: Error, depth = 0): LoggedError {
  // The logger hands over whatever was logged under `err`.
  if (!(err instanceof Error)) return err;
  const failedQuery = err instanceof DrizzleQueryError;
  const message = failedQuery ? `Failed query: ${err.query}` : err.message;
  const stack = err.stack ?? "";
  const out: LoggedError = {
    type: err.constructor.name,
    message,
    // A replacer function: `$$` and `$&` in the statement are not patterns.
    stack: failedQuery ? stack.replace(err.message, () => message) : stack
  };
  for (const [key, value] of Object.entries(err)) {
    if (key === "cause" || key in out) continue;
    if (failedQuery && (key === "params" || key === "query")) continue;
    out[key] = value instanceof Error ? serializeError(value, depth + 1) : value;
  }
  if (err.cause !== undefined && depth < MAX_CAUSE_DEPTH) {
    out.cause = err.cause instanceof Error ? serializeError(err.cause, depth + 1) : err.cause;
  }
  return out;
}
