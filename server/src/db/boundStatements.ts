import type { Queryable } from "../modules/routeUtils/common.js";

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

/**
 * Runs `work` with every statement it sends through `tx` bounded by what is
 * left of the call. Statements go one at a time; immediately before each one
 * the caller's abort and the deadline are checked, and once less than a full
 * bound remains, `lock_timeout` / `statement_timeout` are cut to the time
 * left. After a bound is hit every later statement is refused, so a caller
 * that catches the failure cannot go on writing in the transaction. `tx`
 * keeps its identity (commit guards are keyed by it); its own `query` is
 * restored when `work` ends, before the transaction commits or rolls back.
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
  let tail: Promise<unknown> = Promise.resolve();
  const timeouts = () => send.call(tx, "SELECT set_config('lock_timeout',$1,true), set_config('statement_timeout',$2,true)",
    [`${lockMs}ms`, `${statementMs}ms`]);
  const bounded = async (args: Parameters<Queryable["query"]>) => {
    options.signal?.throwIfAborted();
    const left = Math.floor(deadline - Date.now());
    if (expired || left <= 0) { expired = true; throw busy(); }
    if (left < statementMs) {
      statementMs = left;
      lockMs = Math.min(lockMs, left);
      await timeouts();
    }
    try {
      return await send.apply(tx, args);
    } catch (error) {
      // An optional read inside a savepoint may roll back a NOWAIT failure.
      if (options.recoverLockAtSavepoint && (error as { code?: string })?.code === "55P03") throw error;
      if (timedOut(error)) { expired = true; throw busy(); }
      throw error;
    }
  };
  const left = Math.floor(deadline - Date.now());
  if (left <= 0) throw busy();
  statementMs = Math.min(statementMs, left);
  lockMs = Math.min(lockMs, left);
  await timeouts().catch(error => { throw timedOut(error) ? busy() : error; });
  target.query = ((...args: Parameters<Queryable["query"]>) => {
    const next = tail.then(() => bounded(args));
    tail = next.catch(() => {});
    return next;
  }) as Queryable["query"];
  try {
    const result = await work();
    if (expired || Date.now() >= deadline) throw busy();
    return result;
  } catch (error) {
    if (expired || timedOut(error)) throw busy();
    throw error;
  } finally {
    if (own) Object.defineProperty(target, "query", own);
    else delete (target as { query?: unknown }).query;
  }
}
