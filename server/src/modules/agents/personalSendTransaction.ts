import { boundStatements, type StatementLimits } from "../../db/boundStatements.js";
import { isDatabaseConnectionError } from "../../db/postgresErrors.js";
import { HttpError, type Queryable, withQueryableTransaction } from "../routeUtils/common.js";

/** Bounds of one personal send, from before its transaction starts. It holds the person's account lock throughout. */
export const PERSONAL_SEND_LIMITS: StatementLimits = { lockTimeoutMs: 2_000, statementTimeoutMs: 5_000, deadlineMs: 10_000 };

/** A personal send that reached a bound or could not reach the database. The same `request_id` is safe to send again. */
export class PersonalSendBusy extends HttpError {
  constructor(cause?: unknown) {
    const detail = "The conversation is busy right now. Send the same message again shortly.";
    super(503, detail, { detail, code: "operation_temporarily_unavailable", retryable: true });
    if (cause !== undefined) this.cause = cause;
  }
}

/**
 * One transaction that queues or releases a personal turn, within
 * `PERSONAL_SEND_LIMITS`. Past a bound everything rolls back: the message, its
 * receipt, its Run and its Job. A connection lost around `COMMIT` may have
 * committed; the retry then finds the receipt instead of sending twice.
 */
export async function withPersonalSendTransaction<T>(db: Queryable, work: (tx: Queryable) => Promise<T>): Promise<T> {
  const deadline = Date.now() + PERSONAL_SEND_LIMITS.deadlineMs;
  try {
    return await withQueryableTransaction(db, tx =>
      boundStatements(tx, PERSONAL_SEND_LIMITS, deadline, () => new PersonalSendBusy(), () => work(tx)));
  } catch (error) {
    throw isDatabaseConnectionError(error) ? new PersonalSendBusy(error) : error;
  }
}
