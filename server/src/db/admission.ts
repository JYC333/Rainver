import { AsyncLocalStorage } from "node:async_hooks";
import type { Pool, PoolClient } from "pg";

/**
 * Who may borrow the main pool's connections, decided before `pg` is asked.
 *
 * The pool alone serves whoever queued first, so background transactions that
 * all wait for one row can hold every connection while a person's "stop"
 * cannot even read its session. Work therefore carries a class for its whole
 * asynchronous extent, from authentication to what runs after its commit:
 *
 * - `critical`: a person's send, stop and cancel, and a Host's liveness,
 *   without which its live Runs are given up. May use every connection.
 * - `ordinary`: everything unmarked. Leaves `criticalReserve` free.
 * - `job`: Job lanes, recovery and scheduled tasks. Never more than `jobs`
 *   connections.
 * - `callback`: what a Host reports for its Runs. Never more than `callbacks`
 *   connections. Many can wait for one row, which must not keep the Jobs from
 *   finishing the Runs they belong to, so the two are apart.
 *
 * Every limit but `critical`'s keeps its last connection for work that already
 * holds a client and needs one more to finish and let go. That is enough for one
 * level of nesting, which is all the server's paths use: a transaction that
 * holds a client while a client it borrowed waits for a third can still be
 * stuck until the wait limit, as in a bare pool.
 *
 * A class is a claim on capacity and nothing else: it grants no access, and
 * every caller is authorized exactly as before. Admission adds no connection
 * and never changes which client a statement runs on.
 */
export type WorkClass = "critical" | "ordinary" | "job" | "callback";
const CLASSES: readonly WorkClass[] = ["critical", "ordinary", "job", "callback"];

export const MAIN_POOL_ADMISSION = {
  /** Connections only `critical` work may take. */
  criticalReserve: 3,
  /** Connections `job` and `callback` work may hold. What the two leave of the unreserved ones is always there for `ordinary`. */
  jobs: 6,
  callbacks: 6,
  /** Connections one unit may hold: a request that asks for many things at once must not take everyone's. */
  perUnit: 3,
  /** How long `critical` and `ordinary` work waits, as the pool's own connect timeout. */
  waitMs: 5_000,
  /** `job` and `callback` work has nobody waiting; failing it early would only repeat it. */
  backgroundWaitMs: 30_000,
} as const;
type AdmissionLimits = { [K in keyof typeof MAIN_POOL_ADMISSION]: number };

/** One request, Job, task pass or Host frame, with the connections it holds. `clients` are those it keeps across statements, not single queries. */
interface WorkUnit { readonly workClass: WorkClass; readonly startedAt: number; held: number; clients: number }
const units = new AsyncLocalStorage<WorkUnit>();
/** Everyone outside a unit. Unrelated callers share it, so it counts nothing of its own. */
const UNMARKED: WorkUnit = Object.freeze({ workClass: "ordinary", startedAt: -Infinity, held: 0, clients: 0 });

/** Runs `fn`, and all it awaits or starts, as one unit of `workClass`. Replaces an enclosing unit. */
export function runAsWork<T>(workClass: WorkClass, fn: () => T): T {
  return units.run({ workClass, startedAt: performance.now(), held: 0, clients: 0 }, fn);
}
/** The current unit, to continue it where the runtime loses the asynchronous context. */
export function captureWork(): <T>(fn: () => T) => T {
  const unit = units.getStore();
  return fn => unit ? units.run(unit, fn) : fn();
}

export interface AdmissionCount { held: number; waiting: number }
export type AdmissionCounts = Record<WorkClass, AdmissionCount>;

interface Waiter { unit: WorkUnit; keep: boolean; since: number; admit: () => void; refuse: (error: Error) => void }

class Gate {
  private readonly held: Record<WorkClass, number> = { critical: 0, ordinary: 0, job: 0, callback: 0 };
  private waiters: Waiter[] = [];

  constructor(private readonly size: number, private readonly limits: () => AdmissionLimits) {}

  counts(): AdmissionCounts {
    return Object.fromEntries(CLASSES.map(workClass => [workClass, {
      held: this.held[workClass], waiting: this.waiters.filter(waiter => waiter.unit.workClass === workClass).length,
    }])) as AdmissionCounts;
  }

  /** Takes a slot now, or null when the caller must wait. `keep` says the caller holds a client, not one query. Every waiter still queued is one a limit holds back. */
  tryEnter(unit: WorkUnit, keep: boolean): (() => void) | null {
    return this.admits(unit) ? this.enter(unit, keep) : null;
  }

  wait(unit: WorkUnit, keep: boolean): Promise<() => void> {
    const limits = this.limits(), now = performance.now();
    return new Promise((resolve, reject) => {
      const leave = () => { clearTimeout(timer); this.waiters = this.waiters.filter(item => item !== waiter); };
      const waiter: Waiter = {
        unit, keep,
        // One request, Run tool call or Job borrows many times. Counted from its start, it finishes
        // before a later one begins, instead of going to the back of the queue at each step.
        // A Job can run and an event stream stay open for hours, so past the wait limit a unit
        // counts from now: it can overtake no waiter for longer than that.
        since: now - unit.startedAt < limits.waitMs ? unit.startedAt : now,
        admit: () => { leave(); resolve(this.enter(unit, keep)); },
        refuse: error => { leave(); reject(error); },
      };
      // The pool's own words, so every caller classifies this wait as it does the pool's.
      const timer = setTimeout(() => waiter.refuse(new Error("timeout exceeded when trying to connect")),
        isBackground(unit) ? limits.backgroundWaitMs : limits.waitMs);
      timer.unref();
      this.waiters.push(waiter);
    });
  }

  close(): void {
    for (const waiter of [...this.waiters]) waiter.refuse(new Error("Cannot use a pool after calling end on the pool"));
  }

  /** Whether a limit has room: its last connection is for a unit that holds a client, which cannot give that up until it gets its next. */
  private admits(unit: WorkUnit): boolean {
    const { criticalReserve, jobs, callbacks, perUnit } = this.limits();
    const { critical, ordinary, job, callback } = this.held;
    const unreserved = ordinary + job + callback;
    if (unreserved + critical >= this.size || unit.held >= perUnit) return false;
    if (unit.workClass === "critical") return true;
    const kept = unit.clients > 0 ? 0 : 1;
    if (unreserved + kept >= this.size - criticalReserve) return false;
    return unit.workClass === "ordinary" || this.held[unit.workClass] + kept < (unit.workClass === "job" ? jobs : callbacks);
  }

  private enter(unit: WorkUnit, keep: boolean): () => void {
    const count = (by: 1 | -1) => {
      this.held[unit.workClass] += by;
      if (unit === UNMARKED) return;
      unit.held += by;
      if (keep) unit.clients += by;
    };
    count(1);
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      count(-1);
      this.admitNext();
    };
  }

  private admitNext(): void {
    for (;;) {
      let next: Waiter | undefined;
      for (const waiter of this.waiters) {
        if (this.admits(waiter.unit) && (!next || (rank(waiter.unit) - rank(next.unit) || waiter.since - next.since) < 0)) next = waiter;
      }
      if (!next) return;
      next.admit();
    }
  }
}

const isBackground = (unit: WorkUnit) => unit.workClass === "job" || unit.workClass === "callback";

/** Critical work first, then work that must finish to free the client it holds, then everyone by `since`. */
function rank(unit: WorkUnit): number {
  return unit.workClass === "critical" ? 0 : unit.clients > 0 ? 1 : 2;
}

const gates = new WeakMap<object, Gate>();
let limitsOverride: Partial<AdmissionLimits> | "off" | null = null;
/** Tests change the limits, or measure the pool without admission; `null` restores them. */
export function __setAdmissionLimitsForTests(limits: typeof limitsOverride): void { limitsOverride = limits; }

/** What each class holds and waits for on `pool`; null for a pool without admission. */
export function admissionCounts(pool: Pool): AdmissionCounts | null {
  return gates.get(pool)?.counts() ?? null;
}

type Connected = (error: Error | undefined, client?: PoolClient, done?: PoolClient["release"]) => void;

/**
 * Puts the gate in front of every checkout of `pool` (`pool.query` checks out
 * through `connect` too). A slot is returned exactly once: when the client is
 * released, or when connecting failed. The pool never has more borrowers than
 * connections, so its own queue stays empty.
 */
export function admitCheckouts(pool: Pool, size: number): void {
  const gate = new Gate(size, () => limitsOverride === "off" ? MAIN_POOL_ADMISSION : { ...MAIN_POOL_ADMISSION, ...limitsOverride });
  gates.set(pool, gate);
  const connect = pool.connect.bind(pool) as () => Promise<PoolClient>;
  const checkout = async (leave: () => void): Promise<PoolClient> => {
    let client: PoolClient;
    try { client = await connect(); } catch (error) { leave(); throw error; }
    const release = client.release;
    // `pg` first: the connection is idle, or gone, before the next holder asks for one.
    client.release = destroy => { try { release(destroy); } finally { leave(); } };
    return client;
  };
  (pool as { connect: unknown }).connect = (callback?: Connected): Promise<PoolClient> | undefined => {
    const unit = units.getStore() ?? UNMARKED;
    // `pool.query` checks out with a callback for one statement; everyone else keeps the client.
    const keep = !callback;
    const leave = limitsOverride === "off" ? () => {} : gate.tryEnter(unit, keep);
    const client = leave ? checkout(leave) : gate.wait(unit, keep).then(checkout);
    if (!callback) return client;
    // Out of the promise chain: what the callback throws is its own, as with `pg`.
    client.then(value => process.nextTick(callback, undefined, value, value.release), (error: Error) => process.nextTick(callback, error));
    return undefined;
  };
  const end = pool.end.bind(pool) as (...args: unknown[]) => unknown;
  (pool as { end: unknown }).end = (...args: unknown[]) => { gate.close(); return end(...args); };
}
