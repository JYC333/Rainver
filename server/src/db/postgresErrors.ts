import { DatabaseError } from "pg";

/** Only real PostgreSQL errors can contribute a SQLSTATE to diagnostics. */
export function postgresSqlstate(error: unknown): string | null {
  return error instanceof DatabaseError && error.code && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : null;
}

/** `pg` / `pg-pool` failures that carry no code; matched whole, never by substring. */
const CONNECTION_MESSAGES = new Set([
  "timeout exceeded when trying to connect",
  "timeout expired",
  "Connection terminated",
  "Connection terminated unexpectedly",
  "Connection terminated due to connection timeout",
  "Client has encountered a connection error and is not queryable",
  "Client was closed and is not queryable",
  "Query read timeout",
]);
const SOCKET_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EAI_AGAIN"]);

/** The database could not be reached, or the connection (or a slot for one) was lost. */
export function isDatabaseConnectionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code === "string") {
    // 25P03: the server ended a transaction left idle; 57P01-57P03: shutdown or not yet accepting.
    return code.startsWith("08") || code.startsWith("53") || code === "25P03" || /^57P0[123]$/.test(code) || SOCKET_CODES.has(code);
  }
  return typeof message === "string" && CONNECTION_MESSAGES.has(message);
}

/** A database failure that says nothing about the work: the same work may succeed later. */
export function isTransientDatabaseError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  // Deadlock, serialization conflict, lock timeout, statement timeout or cancellation.
  return code === "40P01" || code === "40001" || code === "55P03" || code === "57014" || isDatabaseConnectionError(error);
}
