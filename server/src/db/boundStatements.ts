import type { Queryable } from "../modules/routeUtils/common.js";
import { isOperationTransaction, operationTransactionHost } from "./operationTransaction.js";

export type StatementLimits = Readonly<{
  lockTimeoutMs: number;
  statementTimeoutMs: number;
  deadlineMs: number;
}>;

// 55P03 lock_not_available (lock_timeout), 57014 query_canceled (statement_timeout).
const timedOut = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "55P03" || code === "57014";
};

/** How far past its deadline an idle transaction may live before PostgreSQL ends it. */
export const IDLE_GRACE_MS = 1_000;

/** What an optional step may still use of the call it is part of (`withStatementBudget`). */
type StepBudget = { readonly budgetMs: number; readonly until: number; over: boolean };
type StepRunner = <T>(budgetMs: number, work: () => Promise<T>) => Promise<T>;
const stepRunners = new WeakMap<object, StepRunner>();

export class StepBudgetExceeded extends Error {
  constructor(budgetMs: number) { super(`not answered within ${budgetMs} ms`); }
}

/**
 * Runs an optional step of a bounded call on a share of its time. Past the
 * share only the step fails (`StepBudgetExceeded`), and the call goes on: the
 * caller must hold a savepoint around it and roll back to it, as
 * `bestEffortStep` does. Without this, a slow optional statement hits the
 * call's own bound, which ends the whole call. In a transaction without bounds
 * the step runs as it is.
 */
export function withStatementBudget<T>(db: Queryable, budgetMs: number, work: () => Promise<T>): Promise<T> {
  const runner = stepRunners.get(isOperationTransaction(db) ? operationTransactionHost(db) : db);
  return runner ? runner(budgetMs, work) : work();
}

/**
 * Runs `work` with every statement it sends through `tx` bounded by what is
 * left of the call. Statements go one at a time; immediately before each one
 * the caller's abort and the deadline are checked, and once less than a full
 * bound remains, `lock_timeout` / `statement_timeout` are cut to the time
 * left. After a bound is hit every later statement is refused, so a caller
 * that catches the failure cannot go on writing in the transaction. `tx`
 * keeps its identity (commit guards are keyed by it); its own `query` is
 * restored when `work` ends, before the transaction commits or rolls back.
 *
 * These checks run only when a statement is sent. For a caller that stops
 * sending (a hung await, a stalled process) PostgreSQL itself ends the session
 * once the transaction has sat idle past the time left plus a grace, which
 * releases its locks; the deadline has passed by then, so the caller sees the
 * same `busy` error and the pool discards the connection.
 */
export async function boundStatements<T>(
  tx: Queryable, limits: StatementLimits, deadline: number, busy: () => Error,
  work: () => Promise<T>, options: { signal?: AbortSignal; recoverLockAtSavepoint?: boolean } = {},
): Promise<T> {
  const target = tx as { query: Queryable["query"] };
  const own = Object.getOwnPropertyDescriptor(target, "query");
  const send = target.query;
  let lockMs: number = limits.lockTimeoutMs, statementMs: number = limits.statementTimeoutMs;
  let expired = false;
  let step: StepBudget | null = null;
  let tail: Promise<unknown> = Promise.resolve();
  const timeouts = (left: number) => send.call(tx,
    "SELECT set_config('lock_timeout',$1,true), set_config('statement_timeout',$2,true), set_config('idle_in_transaction_session_timeout',$3,true)",
    [`${lockMs}ms`, `${statementMs}ms`, `${left + IDLE_GRACE_MS}ms`]);
  const bounded = async (args: Parameters<Queryable["query"]>, within: StepBudget | null) => {
    options.signal?.throwIfAborted();
    // Also what the step had queued before it ran out: it must not run later, outside its savepoint.
    if (within && !within.over && Date.now() >= within.until) within.over = true;
    if (within?.over) throw new StepBudgetExceeded(within.budgetMs);
    const left = Math.floor(deadline - Date.now());
    if (expired || left <= 0) { expired = true; throw busy(); }
    const allowed = within ? Math.max(1, Math.min(left, within.until - Date.now())) : left;
    // A failed transaction accepts nothing before its rollback, a new bound included.
    if (allowed < statementMs && !(typeof args[0] === "string" && /^\s*rollback\s+to\b/i.test(args[0]))) {
      statementMs = allowed;
      lockMs = Math.min(lockMs, allowed);
      await timeouts(left);
    }
    try {
      return await send.apply(tx, args);
    } catch (error) {
      // An optional read inside a savepoint may roll back a NOWAIT failure.
      if (options.recoverLockAtSavepoint && (error as { code?: string })?.code === "55P03") throw error;
      if (timedOut(error) && within && Date.now() < deadline) { within.over = true; throw new StepBudgetExceeded(within.budgetMs); }
      if (timedOut(error)) { expired = true; throw busy(); }
      throw error;
    }
  };
  const left = Math.floor(deadline - Date.now());
  if (left <= 0) throw busy();
  statementMs = Math.min(statementMs, left);
  lockMs = Math.min(lockMs, left);
  await timeouts(left).catch(error => { throw timedOut(error) ? busy() : error; });
  target.query = ((...args: Parameters<Queryable["query"]>) => {
    const within = step;
    const next = tail.then(() => bounded(args, within));
    tail = next.catch(() => {});
    return next;
  }) as Queryable["query"];
  stepRunners.set(tx, async (budgetMs, run) => {
    if (step) throw new Error("An optional step cannot hold another");
    const own: StepBudget = { budgetMs, until: Date.now() + budgetMs, over: false };
    const lock = lockMs, statement = statementMs;
    let lowered = false;
    step = own;
    try {
      const result = await run();
      if (own.over) throw new StepBudgetExceeded(budgetMs);
      lowered = statementMs !== statement || lockMs !== lock;
      return result;
    } finally {
      step = null;
      own.over = true;
      statementMs = statement; lockMs = lock;
      // A step that failed is rolled back to its savepoint, which restores the server's own settings.
      if (lowered) await (tail = tail.then(() => timeouts(Math.max(1, Math.floor(deadline - Date.now())))));
    }
  });
  try {
    const result = await work();
    if (expired || Date.now() >= deadline) throw busy();
    return result;
  } catch (error) {
    if (expired || timedOut(error)) throw busy();
    throw error;
  } finally {
    stepRunners.delete(tx);
    if (own) Object.defineProperty(target, "query", own);
    else delete (target as { query?: unknown }).query;
  }
}
