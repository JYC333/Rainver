import { AsyncLocalStorage } from "node:async_hooks";
import type { FastifyBaseLogger } from "fastify";

/** Operations whose normal HTTP entries emit a single phased timing summary. */
const TIMED_OPERATIONS = new Set<string>(["room.message.send", "run.stop"]);

/** Slow threshold: emitted immediately at `warn`, never rate-limited. */
export const SLOW_OPERATION_WARN_MS = 1_000;
/** Fast baseline sampling interval per operation at `info`; bursts drop to `debug`. */
export const FAST_LOG_MIN_INTERVAL_MS = 5_000;
const MAX_SQL_CLASSES_IN_LOG = 8;

export type OperationTimingEntry = "route_adapter" | "actions_route";
export type OperationTimingPhase =
  | "admit"
  | "resolve"
  | "reserve"
  | "actor"
  | "authorize"
  | "policy"
  | "execute"
  | "record"
  | "after_commit";

export interface OperationTimingInput {
  readonly logger: Pick<FastifyBaseLogger, "info" | "warn" | "debug">;
  readonly entry: OperationTimingEntry;
  readonly startedAt: number;
  readonly authMs: number;
}

interface SqlClassStats {
  count: number;
  totalMs: number;
  maxMs: number;
}

interface SlowestSql {
  class: string;
  phase: string;
  durationMs: number;
}

interface ThrottleState {
  lastInfoAt: number;
  suppressedFast: number;
}

const fastThrottle = new Map<string, ThrottleState>();
const activeAfterCommitTracker = new AsyncLocalStorage<OperationTimingTracker>();

/** Test seam only: resets per-operation fast-log throttling between cases. */
export function __resetOperationTimingThrottleForTests(): void {
  fastThrottle.clear();
}

export function isTimedOperation(operationId: string): boolean {
  return TIMED_OPERATIONS.has(operationId);
}

/** Runs an `afterCommit` hook with the active tracker bound for optional sub-phase timings. */
export function runWithAfterCommitTiming<T>(
  tracker: OperationTimingTracker | undefined,
  work: () => Promise<T>,
): Promise<T> {
  return tracker ? activeAfterCommitTracker.run(tracker, work) : work();
}

/** Records a sub-phase duration inside an active timed `afterCommit` (no-op otherwise). */
export function recordAfterCommitPhase(phase: string, durationMs: number): void {
  activeAfterCommitTracker.getStore()?.addAfterCommitPhase(phase, durationMs);
}

const SAFE_IDENTIFIER = /^[a-z_][a-z0-9_]{0,47}$/;

function sanitizeTableName(raw: string | undefined): string {
  if (!raw) return "other";
  const normalized = raw.toLowerCase();
  return SAFE_IDENTIFIER.test(normalized) ? normalized : "other";
}

function stripLeadingSqlComments(sql: string): string {
  let s = sql.trimStart();
  while (true) {
    if (s.startsWith("--")) {
      const nl = s.indexOf("\n");
      s = nl === -1 ? "" : s.slice(nl + 1).trimStart();
    } else if (s.startsWith("/*")) {
      const end = s.indexOf("*/");
      s = end === -1 ? "" : s.slice(end + 2).trimStart();
    } else {
      break;
    }
  }
  return s;
}

function extractCteNames(sql: string): Set<string> {
  const names = new Set<string>();
  if (!/^with\b/i.test(sql)) return names;
  // Commas after `)` are not word boundaries, so later CTEs must not require `\b` before `,`.
  for (const match of sql.matchAll(/(?:\bwith(?:\s+recursive)?|,)\s+([a-z_][a-z0-9_]*)\s*(?:\([^)]*\))?\s+as\b/gi)) {
    const name = match[1]?.toLowerCase();
    if (name) names.add(name);
  }
  return names;
}

function extractPrimaryFromTable(sql: string, cteNames: ReadonlySet<string>): string {
  for (const match of sql.matchAll(/\bfrom\s+(?:only\s+)?(?:public\.)?([a-z_][a-z0-9_]*)\b/gi)) {
    const candidate = match[1]?.toLowerCase();
    if (!candidate || candidate === "unnest" || candidate === "lateral" || cteNames.has(candidate)) continue;
    return sanitizeTableName(candidate);
  }
  return "other";
}

/**
 * Maps a SQL statement to a bounded, parameter-free statement class tag.
 * Never returns SQL text, literals, or bound parameter values.
 */
export function classifySqlStatement(sql: string): string {
  const cleaned = stripLeadingSqlComments(sql);
  if (!cleaned) return "other";

  if (/^(?:begin|commit|rollback|savepoint|release\s+savepoint|set\s+(?:local\s+|session\s+)?transaction|abort|end)\b/i.test(cleaned)) {
    return "tx.control";
  }
  // Try-locks return immediately; they are lock-shaped SQL, not wait-capable locks.
  if (/\bpg_try_advisory_(?:xact_)?lock(?:_shared)?\b/i.test(cleaned)) {
    return "lock.advisory_try";
  }
  if (/\bpg_advisory_(?:xact_)?lock(?:_shared)?\b/i.test(cleaned)) {
    return "lock.advisory";
  }

  const cteNames = extractCteNames(cleaned);

  // Explicit row-locking statements (wait-prone classes stay distinct from plain reads).
  if (/\bfor\s+(?:(?:no\s+key\s+)?update|(?:key\s+)?share)\b/i.test(cleaned)) {
    const table = extractPrimaryFromTable(cleaned, cteNames);
    if (table === "operation_idempotency") return "lock.op_idempotency";
    return `lock.${table}`;
  }

  // DML statements (including CTE-wrapped writes such as `WITH updated AS (UPDATE runs ...)`).
  const insertMatch = cleaned.match(/\binsert\s+into\s+(?:public\.)?([a-z_][a-z0-9_]*)\b/i);
  if (insertMatch) {
    const table = sanitizeTableName(insertMatch[1]);
    if (table === "operation_idempotency") return "op.idempotency";
    if (table === "policy_decision_records") return "op.policy";
    return `insert.${table}`;
  }

  const updateMatch = cleaned.match(/\bupdate\s+(?:only\s+)?(?:public\.)?([a-z_][a-z0-9_]*)\b/i);
  if (updateMatch) {
    const table = sanitizeTableName(updateMatch[1]);
    if (table === "operation_idempotency") return "op.idempotency";
    return `update.${table}`;
  }

  const deleteMatch = cleaned.match(/\bdelete\s+from\s+(?:only\s+)?(?:public\.)?([a-z_][a-z0-9_]*)\b/i);
  if (deleteMatch) {
    const table = sanitizeTableName(deleteMatch[1]);
    if (table === "operation_idempotency") return "op.idempotency";
    return `delete.${table}`;
  }

  if (/^(?:select|with)\b/i.test(cleaned)) {
    const table = extractPrimaryFromTable(cleaned, cteNames);
    if (table === "operation_idempotency") return "op.idempotency";
    if (table === "policy_decision_records") return "op.policy";
    return `select.${table}`;
  }

  return "other";
}

function roundMs(ms: number): number {
  return Math.max(0, Math.round(ms * 10) / 10);
}

/** Collects per-phase and per-SQL-class durations for one timed operation invocation. */
export class OperationTimingTracker {
  private readonly phases = new Map<string, number>();
  private readonly afterCommitPhases = new Map<string, number>();
  private readonly sqlClasses = new Map<string, SqlClassStats>();
  private currentPhase: string = "admit";
  private sqlCount = 0;
  private sqlTotalMs = 0;
  private sqlLockMs = 0;
  private slowestSql: SlowestSql | null = null;
  private txConnectMs = 0;
  private txBeginMs = 0;
  private txCommitMs = 0;
  private txTotalMs = 0;
  private txOutcome: "committed" | "rolled_back" | "not_started" = "not_started";

  constructor(
    readonly operation: string,
    private readonly input: OperationTimingInput,
  ) {}

  setPhase(phase: OperationTimingPhase): void {
    this.currentPhase = phase;
  }

  addPhaseDuration(phase: OperationTimingPhase, ms: number): void {
    this.phases.set(phase, (this.phases.get(phase) ?? 0) + ms);
  }

  addAfterCommitPhase(phase: string, ms: number): void {
    this.afterCommitPhases.set(phase, (this.afterCommitPhases.get(phase) ?? 0) + ms);
  }

  async measurePhase<T>(phase: OperationTimingPhase, fn: () => Promise<T>): Promise<T> {
    const previous = this.currentPhase;
    this.currentPhase = phase;
    const start = performance.now();
    try {
      return await fn();
    } finally {
      this.addPhaseDuration(phase, performance.now() - start);
      this.currentPhase = previous;
    }
  }

  recordConnect(ms: number): void {
    this.txConnectMs += ms;
  }

  recordBegin(ms: number): void {
    this.txBeginMs += ms;
  }

  recordCommit(ms: number, outcome: "committed" | "rolled_back"): void {
    this.txCommitMs += ms;
    this.txOutcome = outcome;
  }

  recordTxTotal(ms: number): void {
    this.txTotalMs += ms;
  }

  recordSql(sql: string, durationMs: number): void {
    try {
      this.recordSqlClass(classifySqlStatement(sql), durationMs);
    } catch {
      // Diagnostic SQL observation must never alter the operation or hide a SQL error.
    }
  }

  recordSqlClass(sqlClass: string, durationMs: number): void {
    try {
      this.recordSqlClassUnsafe(sqlClass, durationMs);
    } catch {
      // Diagnostic SQL observation must never alter the operation or hide a SQL error.
    }
  }

  private recordSqlClassUnsafe(sqlClass: string, durationMs: number): void {
    this.sqlCount++;
    this.sqlTotalMs += durationMs;
    // Blocking lock SQL duration includes execution plus any wait; it is not pg_locks wait time.
    // Try-locks return immediately and stay out of this wait-capable bucket.
    if (sqlClass.startsWith("lock.") && sqlClass !== "lock.advisory_try") this.sqlLockMs += durationMs;
    const stats = this.sqlClasses.get(sqlClass);
    if (stats) {
      stats.count++;
      stats.totalMs += durationMs;
      if (durationMs > stats.maxMs) stats.maxMs = durationMs;
    } else {
      this.sqlClasses.set(sqlClass, { count: 1, totalMs: durationMs, maxMs: durationMs });
    }
    if (!this.slowestSql || durationMs > this.slowestSql.durationMs) {
      this.slowestSql = { class: sqlClass, phase: this.currentPhase, durationMs };
    }
  }

  emit(meta: { httpStatus: number; replayed: boolean; outcome: string }): void {
    try {
      const totalMs = Math.max(0, performance.now() - this.input.startedAt);
      const authMs = Math.max(0, this.input.authMs);
      const admitMs = this.phases.get("admit") ?? 0;
      const resolveMs = this.phases.get("resolve") ?? 0;
      const reserveMs = this.phases.get("reserve") ?? 0;
      const actorMs = this.phases.get("actor") ?? 0;
      const authorizeMs = this.phases.get("authorize") ?? 0;
      const policyMs = this.phases.get("policy") ?? 0;
      const executeMs = this.phases.get("execute") ?? 0;
      const recordMs = this.phases.get("record") ?? 0;
      const afterCommitMs = this.phases.get("after_commit") ?? 0;
      // Top-level non-overlapping buckets: auth + admit + tx_connect + tx_total + after_commit.
      // Inside tx_total: tx_begin + resolve + reserve + actor + authorize + policy + execute + record + tx_commit.
      const txInteriorMs = this.txBeginMs + resolveMs + reserveMs + actorMs + authorizeMs + policyMs + executeMs + recordMs + this.txCommitMs;
      const accountedMs = authMs + admitMs + this.txConnectMs + Math.max(this.txTotalMs, txInteriorMs) + afterCommitMs;
      const otherMs = Math.max(0, totalMs - accountedMs);

      const topSqlClasses = [...this.sqlClasses.entries()]
        .sort((a, b) => b[1].totalMs - a[1].totalMs)
        .slice(0, MAX_SQL_CLASSES_IN_LOG)
        .map(([sqlClass, stats]) => ({
          class: sqlClass,
          count: stats.count,
          total_ms: roundMs(stats.totalMs),
          max_ms: roundMs(stats.maxMs),
        }));

      const afterCommitBreakdown = this.afterCommitPhases.size > 0
        ? Object.fromEntries([...this.afterCommitPhases.entries()].map(([k, v]) => [`${k}_ms`, roundMs(v)]))
        : undefined;

      const slowOrError = totalMs >= SLOW_OPERATION_WARN_MS || meta.httpStatus >= 500;
      const now = Date.now();
      const throttle = fastThrottle.get(this.operation) ?? { lastInfoAt: -Infinity, suppressedFast: 0 };

      let level: "warn" | "info" | "debug";
      let suppressedFastCount = 0;
      if (slowOrError) {
        level = "warn";
        suppressedFastCount = throttle.suppressedFast;
        throttle.suppressedFast = 0;
        fastThrottle.set(this.operation, throttle);
      } else if (now - throttle.lastInfoAt >= FAST_LOG_MIN_INTERVAL_MS) {
        level = "info";
        suppressedFastCount = throttle.suppressedFast;
        throttle.lastInfoAt = now;
        throttle.suppressedFast = 0;
        fastThrottle.set(this.operation, throttle);
      } else {
        level = "debug";
        throttle.suppressedFast++;
        fastThrottle.set(this.operation, throttle);
      }

      const payload: Record<string, unknown> = {
        operation: this.operation,
        entry: this.input.entry,
        http_status: meta.httpStatus,
        replayed: meta.replayed,
        outcome: meta.outcome,
        tx_outcome: this.txOutcome,
        total_ms: roundMs(totalMs),
        auth_ms: roundMs(authMs),
        admit_ms: roundMs(admitMs),
        tx_connect_ms: roundMs(this.txConnectMs),
        tx_begin_ms: roundMs(this.txBeginMs),
        resolve_ms: roundMs(resolveMs),
        reserve_ms: roundMs(reserveMs),
        actor_ms: roundMs(actorMs),
        authorize_ms: roundMs(authorizeMs),
        policy_ms: roundMs(policyMs),
        execute_ms: roundMs(executeMs),
        record_ms: roundMs(recordMs),
        tx_commit_ms: roundMs(this.txCommitMs),
        tx_total_ms: roundMs(this.txTotalMs),
        after_commit_ms: roundMs(afterCommitMs),
        other_ms: roundMs(otherMs),
        sql_count: this.sqlCount,
        sql_total_ms: roundMs(this.sqlTotalMs),
        sql_lock_ms: roundMs(this.sqlLockMs),
        slowest_sql: this.slowestSql
          ? {
              class: this.slowestSql.class,
              phase: this.slowestSql.phase,
              duration_ms: roundMs(this.slowestSql.durationMs),
            }
          : null,
        sql_classes: topSqlClasses,
        ...(afterCommitBreakdown ? { after_commit_phases: afterCommitBreakdown } : {}),
        ...(suppressedFastCount > 0 ? { suppressed_fast_count: suppressedFastCount } : {}),
      };

      this.input.logger[level](payload, "operation timing");
    } catch {
      // Diagnostic timing must never alter or fail an operation response.
    }
  }
}
