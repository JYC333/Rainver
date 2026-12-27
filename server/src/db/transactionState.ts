import type { Queryable } from "../modules/routeUtils/common.js";
import { isOperationTransaction, operationTransactionHost } from "./operationTransaction.js";

/**
 * What a `Queryable` is right now, read without sending SQL:
 *
 * - `pool`: every statement takes its own connection and commits by itself; a savepoint is an error there;
 * - `transaction`: a client inside an open transaction;
 * - `aborted`: a client whose open transaction already failed; it accepts nothing but a rollback;
 * - `idle_client`: a checked-out or standalone client outside a transaction.
 */
export type QueryableState = "pool" | "transaction" | "aborted" | "idle_client";

/**
 * Reads the state from what the server last reported on the connection (`ReadyForQuery`, kept by `pg`), so
 * a caller never finds out by sending a `SAVEPOINT` that fails. A core operation port is always inside its
 * host's transaction. A handle that is neither a pool nor a `pg` client is a wrapper its creator made over a
 * transaction, as `withQueryableTransaction` also treats it.
 */
export function queryableState(db: Queryable): QueryableState {
  if (isOperationTransaction(db)) return queryableState(operationTransactionHost(db));
  const handle = db as Queryable & { connect?: unknown; release?: unknown; getTransactionStatus?: () => "I" | "T" | "E" | null };
  if (typeof handle.getTransactionStatus === "function") {
    const status = handle.getTransactionStatus();
    return status === "T" ? "transaction" : status === "E" ? "aborted" : "idle_client";
  }
  return typeof handle.connect === "function" && typeof handle.release !== "function" ? "pool" : "transaction";
}
