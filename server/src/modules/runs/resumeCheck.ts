import { boundStatements } from "../../db/boundStatements.js";
import { independentPoolOrNull, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";

const RESUME_LIMITS = { lockTimeoutMs: 2_000, statementTimeoutMs: 5_000, deadlineMs: 10_000 };

export class ResumeCheckBusy extends Error {
  constructor() { super("Conversation resume check timed out"); }
}

/** Each check owns its limits. Never change settings on a borrowed transaction. */
export function withResumeCheck<T>(db: Queryable, work: (tx: Queryable) => Promise<T>): Promise<T> {
  if (!independentPoolOrNull(db)) return work(db);
  const deadline = Date.now() + RESUME_LIMITS.deadlineMs;
  return withQueryableTransaction(db, tx => boundStatements(tx, RESUME_LIMITS, deadline,
    () => new ResumeCheckBusy(), () => work(tx), { recoverLockAtSavepoint: true }));
}
