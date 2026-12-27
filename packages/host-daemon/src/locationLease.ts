/**
 * One execution lease per WorkspaceLocation: a reader–writer lock.
 *
 * Two writers in one checkout would each capture the other's edits in their
 * diff, race each other's commits, and see files change under them mid-turn.
 * So a writer holds every Location it may write — its Primary and each
 * attachment granted `write` — exclusively, from launch until its diff is
 * captured, and the next writer waits in arrival order.
 *
 * A Run the namespace binds read-only (a strict host's `read_only` dispatch)
 * holds its Locations *shared*: any number of readers at once, never beside a
 * writer. So a review reads one version of the directory for its whole run —
 * no writer can start until the readers have finished, and a reader arriving
 * while a writer runs waits for it. Arrival order is kept across modes: a
 * reader that arrives after a waiting writer queues behind it rather than
 * joining the readers already in, so a stream of reviews cannot starve a
 * writer. A Run in a managed workspace, and a Task Run in a worktree of its
 * own, take no lease on those (hosts.md, "Location lease").
 *
 * A Task worktree has a lease of its own under a key that is not a Location
 * id (`taskLeaseKey`): its Runs take it like any writer, so a second launch of
 * the Task queues, and its settle, branch delete and sweep take it without
 * waiting (`tryAcquireLease`) and refuse or skip while anyone holds or awaits it.
 *
 * Several leases are always taken in sorted Location-id order, whatever their
 * mode, so two Runs that each need two Locations cannot each hold one and wait
 * for the other. The execution planner adds canonical physical-path and git-common-directory
 * keys alongside Location ids, so configured overlapping roots and path aliases
 * cannot admit a writer beside an enforced reader. These are the same FIFO
 * lease mechanism, not a separate queue.
 *
 * In-process state for this daemon's lifetime, keyed like `activeRuns`: a
 * lease outlives a WebSocket reconnect along with the Run that holds it.
 * Holders and waiters are launch attempts: a supervisor retry reuses the run
 * id, and one attempt's release or cancellation must not touch another's.
 */

type LeaseMode = "exclusive" | "shared";

interface Waiter {
  launchId: string;
  mode: LeaseMode;
  grant: () => void;
}

interface LocationLease {
  mode: LeaseMode;
  /** One holder when exclusive; any number of readers when shared. */
  holders: Set<string>;
  queue: Waiter[];
}

/** Who asks for leases: one attempt to launch a Run, or anything else that holds some. */
export interface LeaseAttempt {
  runId: string;
  launchId: string;
  /**
   * Aborted when this attempt is stopped, by whoever began it and for as long
   * as it lasts. A wait under way ends then, and none begins after it, however
   * often the attempt gives its leases back and asks for others.
   */
  stopped?: AbortSignal;
}

interface Attempt {
  launchId: string;
  /** Every lease this attempt asks for, held or not yet. */
  ids: readonly string[];
  cancelled: boolean;
  /** Takes this attempt out of whichever queue it is in, when it is in one. */
  cancelWait: (() => void) | null;
}

const leases = new Map<string, LocationLease>();
/** Attempts between asking for their leases and holding all of them, by launch id. */
const acquiring = new Map<string, Attempt>();
const launchOwners = new Map<string, string>();

/** Live workspace operations may cooperate only with their own exclusive launch. */
export function leaseOwnedByRun(key:string,runId:string):boolean {
  const lease=leases.get(key);
  return lease?.mode==='exclusive'&&lease.holders.size===1
    &&launchOwners.get([...lease.holders][0]!)===runId;
}

/** What `acquireLocationLeases` answers: every lease is held, or the attempt was stopped or its wait cancelled and none is. */
type LeaseOutcome = "acquired" | "cancelled";

/**
 * Takes every named Location's lease for one launch attempt, waiting in each
 * queue in turn. `onQueued` fires at most once, the first time the attempt
 * has to wait — the caller tells the control plane, so a person sees "waiting
 * for the directory" rather than a turn that silently does nothing.
 */
export async function acquireLocationLeases(
  locationIds: readonly string[],
  attempt: LeaseAttempt,
  onQueued: () => void,
  /** Of these, the ones taken shared (a reader); one also listed exclusive is exclusive. */
  sharedIds: readonly string[] = [],
): Promise<LeaseOutcome> {
  const { stopped } = attempt;
  if (stopped?.aborted) return "cancelled";
  const exclusive = new Set(locationIds);
  const ids = [...new Set([...locationIds, ...sharedIds])].sort();
  const state: Attempt = { launchId: attempt.launchId, ids, cancelled: false, cancelWait: null };
  const stop = () => cancelWaiting(state);
  stopped?.addEventListener("abort", stop);
  acquiring.set(attempt.launchId, state);
  launchOwners.set(attempt.launchId,attempt.runId);
  const held: string[] = [];
  let notified = false;
  const queued = () => {
    if (notified) return;
    notified = true;
    onQueued();
  };
  try {
    // Registered in `acquiring` first, so no gate can open on these Locations
    // from here on; one already open is waited out before any lease is taken.
    const locations = ids.map(leaseKeyLocation);
    for (let gate = gateAmong(locations); gate && !state.cancelled; gate = gateAmong(locations)) {
      queued();
      await new Promise<void>((resolve) => {
        state.cancelWait = () => { state.cancelWait = null; resolve(); };
        void gate!.released.then(() => { state.cancelWait = null; resolve(); });
      });
    }
    for (const id of ids) {
      if (state.cancelled) break;
      if ((await acquireOne(id, state, exclusive.has(id) ? "exclusive" : "shared", queued)) === "cancelled") break;
      held.push(id);
    }
    if (state.cancelled || held.length !== ids.length) {
      releaseLocationLeases(held, attempt.launchId);
      return "cancelled";
    }
    return "acquired";
  } finally {
    stopped?.removeEventListener("abort", stop);
    acquiring.delete(attempt.launchId);
    if(![...leases.values()].some(lease=>lease.holders.has(attempt.launchId)))launchOwners.delete(attempt.launchId);
  }
}

function acquireOne(locationId: string, state: Attempt, mode: LeaseMode, onQueued: () => void): Promise<LeaseOutcome> {
  const lease = leases.get(locationId);
  if (!lease) {
    leases.set(locationId, { mode, holders: new Set([state.launchId]), queue: [] });
    return Promise.resolve("acquired");
  }
  // A reader joins readers only while nobody waits: a waiting writer came first.
  if (mode === "shared" && lease.mode === "shared" && lease.queue.length === 0) {
    lease.holders.add(state.launchId);
    return Promise.resolve("acquired");
  }
  return new Promise<LeaseOutcome>((resolve) => {
    const waiter: Waiter = {
      launchId: state.launchId,
      mode,
      grant: () => {
        state.cancelWait = null;
        resolve("acquired");
      },
    };
    lease.queue.push(waiter);
    state.cancelWait = () => {
      const index = lease.queue.indexOf(waiter);
      if (index >= 0) lease.queue.splice(index, 1);
      state.cancelWait = null;
      resolve("cancelled");
      // A writer that gave up waiting may have been all that kept readers out.
      if (index === 0) admitWaiting(locationId);
    };
    onQueued();
  });
}

/**
 * Hands a Location on from the front of its queue: to the next writer when it
 * is free, or to every reader at the front while it is free or held by
 * readers. Frees it when nobody holds or awaits it.
 */
function admitWaiting(locationId: string): void {
  const lease = leases.get(locationId);
  if (!lease) return;
  while (lease.queue.length > 0) {
    const next = lease.queue[0]!;
    if (next.mode === "exclusive") {
      if (lease.holders.size > 0) return;
      lease.queue.shift();
      lease.mode = "exclusive";
      lease.holders.add(next.launchId);
      next.grant();
      return;
    }
    if (lease.holders.size > 0 && lease.mode === "exclusive") return;
    lease.queue.shift();
    lease.mode = "shared";
    lease.holders.add(next.launchId);
    next.grant();
  }
  if (lease.holders.size === 0) leases.delete(locationId);
}

/**
 * Takes one lease only if nobody holds it, for work that must not wait behind
 * a Run and must not run beside one (a Task worktree's settle, delete and
 * sweep). `holderId` is released with `releaseLocationLeases` like a launch id.
 */
export function tryAcquireLease(key: string, holderId: string): boolean {
  if (isLeaseBusy(key)) return false;
  leases.set(key, { mode: "exclusive", holders: new Set([holderId]), queue: [] });
  return true;
}

/**
 * Joins a lease shared without waiting: only while nobody holds it
 * exclusively or waits for it. For maintenance that must not wait behind the
 * exclusive holder of a repository gate (`repositoryGate.ts`) yet runs beside
 * other sharers. Released with `releaseLocationLeases`.
 */
export function tryShareLease(key: string, holderId: string): boolean {
  const lease = leases.get(key);
  if (!lease) {
    leases.set(key, { mode: "shared", holders: new Set([holderId]), queue: [] });
    return true;
  }
  if (lease.mode !== "shared" || lease.queue.length > 0) return false;
  lease.holders.add(holderId);
  return true;
}

/**
 * The lease of the worktree itself, beside the one of its Task or workspace
 * (`taskLeaseKey`). A Run holds that one until it is over; this one only says
 * whether the worktree is being worked in or changed. Host commands share it
 * for as long as they run. Whatever makes, replaces or removes the worktree
 * takes it exclusively: a launch while it prepares, not while its Run runs, so
 * a command can run beside the Run. Who has it and waits for another lease
 * would have a command wait for that too, so it is taken last: it sorts behind
 * every other key.
 */
export function worktreeLeaseKey(taskKey: string): string {
  return `${WORKTREE_LEASE}${taskKey}`;
}
const WORKTREE_LEASE = "worktree:";

/** The Location a lease key belongs to: its own id, or one of its Task / workspace worktrees. */
export function leaseKeyLocation(key: string): string | null {
  if (key.startsWith(WORKTREE_LEASE)) return leaseKeyLocation(key.slice(WORKTREE_LEASE.length));
  const parts = key.split(":");
  if (parts.length === 1) return key;
  return (parts[0] === "task" || parts[0] === "workspace") && parts[1] ? parts[1] : null;
}

/**
 * Location gates (hosts.md, "Controlled Git publication"): exclusive
 * repository maintenance that moves a person's branch. While a Location is
 * gated no lease of it — the Location, any Task worktree, any isolated
 * workspace — can be taken: a launch waits at the gate (as "waiting for the
 * directory") and a non-waiting holder (`tryAcquireLease`, so `withTaskHeld`:
 * settle, delete, sweep, legacy merge, cleanup) is refused as busy; a host
 * command waits in `enterLocations`. A gate is taken only when nothing of the
 * Location is held, awaited, being acquired or in use, in one synchronous
 * step, so nothing can start between the check and the hold.
 */
interface Gate { holder: string; released: Promise<void>; release: () => void }
const gates = new Map<string, Gate>();
/** Uses of a Location that hold no lease (host commands), by Location id. */
const locationUses = new Map<string, number>();

function locationActive(locationId: string): boolean {
  for (const [key, lease] of leases) {
    if (leaseKeyLocation(key) !== locationId) continue;
    if (lease.holders.size > 0 || lease.queue.length > 0) return true;
  }
  for (const attempt of acquiring.values()) if (attempt.ids.some((id) => leaseKeyLocation(id) === locationId)) return true;
  return (locationUses.get(locationId) ?? 0) > 0;
}

/**
 * Gates every named Location and takes each extra key (canonical path and
 * git-directory keys) exclusively, or does nothing and answers null when any
 * of them is busy. The returned function releases them.
 */
export function tryGateLocations(locationIds: readonly string[], keys: readonly string[], holder: string): (() => void) | null {
  const ids = [...new Set(locationIds)];
  if (ids.some((id) => gates.has(id) || locationActive(id)) || keys.some(isLeaseBusy)) return null;
  const opened: Gate[] = [];
  for (const id of ids) {
    let release!: () => void;
    const released = new Promise<void>((done) => { release = done; });
    const gate = { holder, released, release };
    gates.set(id, gate);
    opened.push(gate);
  }
  const extra = [...new Set(keys)];
  for (const key of extra) leases.set(key, { mode: "exclusive", holders: new Set([holder]), queue: [] });
  let done = false;
  return () => {
    if (done) return;
    done = true;
    for (const id of ids) if (gates.get(id)?.holder === holder) gates.delete(id);
    releaseLocationLeases(extra, holder);
    for (const gate of opened) gate.release();
  };
}

/** The first gate among these Locations, or null when none is gated. */
function gateAmong(locationIds: readonly (string | null)[]): Gate | null {
  for (const id of locationIds) {
    const gate = id ? gates.get(id) : undefined;
    if (gate) return gate;
  }
  return null;
}

/**
 * Marks these Locations in use by work that takes no lease (a host command),
 * after waiting for any gate on them. The returned function ends the use.
 */
export async function enterLocations(locationIds: readonly string[]): Promise<() => void> {
  const ids = [...new Set(locationIds)];
  for (let gate = gateAmong(ids); gate; gate = gateAmong(ids)) await gate.released;
  for (const id of ids) locationUses.set(id, (locationUses.get(id) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    for (const id of ids) {
      const left = (locationUses.get(id) ?? 1) - 1;
      if (left > 0) locationUses.set(id, left);
      else locationUses.delete(id);
    }
  };
}

/** Whether a lease is held, a launch attempt is waiting to take it, or its Location is gated. */
export function isLeaseBusy(key: string): boolean {
  if (leases.has(key)) return true;
  const location = leaseKeyLocation(key);
  if (location && gates.has(location)) return true;
  for (const attempt of acquiring.values()) if (attempt.ids.includes(key)) return true;
  return false;
}

/**
 * Gives up this attempt's hold on each Location; the last holder hands it to
 * whoever waits next (`admitWaiting`). Only a holder's own release counts, so
 * a late or repeated call from an attempt that no longer holds a lease cannot
 * hand someone else's directory away.
 */
export function releaseLocationLeases(locationIds: readonly string[], launchId: string): void {
  for (const locationId of locationIds) {
    const held = leases.get(locationId);
    if (!held || !held.holders.delete(launchId)) continue;
    admitWaiting(locationId);
  }
  if(![...leases.values()].some(lease=>lease.holders.has(launchId))&&!acquiring.has(launchId))launchOwners.delete(launchId);
}

/** Ends an attempt's wait, also one just granted that it does not know of yet: it then gives back what it was given. */
function cancelWaiting(attempt: Attempt): void {
  attempt.cancelled = true;
  attempt.cancelWait?.();
}

/** Ends every wait under way, whoever waits, for a host whose registration was revoked. */
export function cancelAllLeaseWaits(): void {
  for (const attempt of acquiring.values()) cancelWaiting(attempt);
}

/** Whether anything is waiting for a lease; a restart must not drop it. */
export function hasLeaseWaiters(): boolean {
  return acquiring.size > 0;
}
