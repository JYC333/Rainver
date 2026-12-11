import { DatabaseError } from "pg";

/** Only real PostgreSQL errors can contribute a SQLSTATE to diagnostics. */
export function postgresSqlstate(error: unknown): string | null {
  return error instanceof DatabaseError && error.code && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : null;
}
