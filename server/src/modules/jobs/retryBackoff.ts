import { isTransientDatabaseError } from "../../db/postgresErrors.js";

const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 60_000;

/**
 * Whether a failed attempt met a passing fault: the database (contention, a
 * lost connection, an exhausted pool), or an error its owner declared
 * retryable (`OperationError.retryable`, a provider's `transient` or
 * `rate_limit` class). Causes are followed, since handlers wrap what they
 * report. Everything else is judged deterministic.
 */
export function isTransientJobFailure(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth++) {
    const { retryable, resilience, cause } = current as {
      retryable?: unknown; resilience?: { failure_class?: unknown } | null; cause?: unknown;
    };
    if (retryable === false) return false;
    if (retryable === true || resilience?.failure_class === "transient" || resilience?.failure_class === "rate_limit"
      || isTransientDatabaseError(current)) return true;
    current = cause;
  }
  return false;
}

/** Exponential in the attempts already spent, capped, with half of it random so lanes that failed together spread out. */
export function transientRetryDelayMs(attempts: number, random: () => number = Math.random): number {
  const ceiling = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** Math.min(30, Math.max(0, attempts - 1)));
  return Math.round(ceiling / 2 + random() * ceiling / 2);
}
