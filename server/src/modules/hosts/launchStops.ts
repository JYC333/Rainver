/** How long a Host has to confirm the end of a launch after a graceful stop, and then after a forced one. */
export const STOP_GRACE_MS = 5_000, STOP_FORCED_MS = 2_000;

/** Beyond this many, a Host that stays away loses the oldest stop it is owed, a graceful one before any forced one. */
const MAX_OWED_STOPS_PER_HOST = 500;

/** How a stop ended for everybody who asked for it. */
export interface LaunchStopOutcome {
  /** The Host said this exact launch has ended, or it never left this server. */
  confirmed_exit: boolean;
  force_kill_escalated: boolean;
  /** The launch was given back unsent meanwhile: no Host has it, and none confirmed anything. */
  released: boolean;
}

export interface LaunchStopRequest {
  /** Skip the grace, or end the one under way. */
  force?: boolean;
  /** Whether the launch was given back unsent. Read before a graceful stop is escalated. */
  released?: () => Promise<boolean>;
}

interface LaunchStop {
  readonly hostId: string; readonly runId: string; readonly launchId: string;
  readonly outcome: Promise<LaunchStopOutcome>;
  readonly settle: (end: { confirmed_exit: boolean; released?: boolean }) => void;
  readonly released: Set<() => Promise<boolean>>;
  forced: boolean;
  /** Whether the current signal was handed to the Host's connection. */
  delivered: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * The stops under way, one per launch however many ask for it: a person, the
 * Run's cancellation Job, its time limit and its own adapter can all stop the
 * same launch, and each starting its own would cut the others' grace short.
 *
 * graceful → `STOP_GRACE_MS` → forced → `STOP_FORCED_MS` → unconfirmed. A later
 * request joins the one under way and can only move it forward. Every state has
 * a timer, so a stop always ends.
 *
 * A signal that could not leave, graceful or forced, first or escalated, ends
 * its stop unconfirmed and is owed to the Host at its strength: the Host may
 * still be running the launch, or have it queued for its Location and start it
 * later. `reconnected` sends what is owed, each naming its launch, so a retry
 * of the same Run is untouched. A Host that no longer has one says it has ended.
 */
export class LaunchStops {
  private readonly active = new Map<string, LaunchStop>();
  /** By Host, then launch: the strongest signal it has not been handed. */
  private readonly owed = new Map<string, Map<string, { runId: string; force: boolean }>>();

  constructor(
    /** Hands the Host one `terminate` frame for this launch; false when it could not leave, never a throw. */
    private readonly signal: (hostId: string, runId: string, launchId: string, force: boolean) => boolean,
    /** A revoked Host never reconnects: it is owed nothing. */
    private readonly revoked: (hostId: string) => boolean,
  ) {}

  /** `delivered`: whether the Host was handed the signal this request asks for, now or before. */
  request(hostId: string, runId: string, launchId: string, { force = false, released }: LaunchStopRequest = {}): { delivered: boolean; outcome: Promise<LaunchStopOutcome> } {
    const underWay = this.active.get(stopKey(hostId, runId, launchId));
    const stop = underWay ?? this.open(hostId, runId, launchId, force);
    if (released) stop.released.add(released);
    if (!underWay) {
      this.wait(stop, force ? STOP_FORCED_MS : STOP_GRACE_MS);
      this.send(stop);
    } else if (force) this.force(stop);
    return { delivered: stop.delivered, outcome: stop.outcome };
  }

  /** The launch has ended, or never left. */
  exited(hostId: string, runId: string, launchId: string): void {
    this.paid(hostId, launchId);
    this.active.get(stopKey(hostId, runId, launchId))?.settle({ confirmed_exit: true });
  }

  /** The Host's connection is gone, and what the stops under way last sent may be lost with it: it is owed again, however each stop ends. */
  disconnected(hostId: string): void {
    for (const stop of this.active.values()) {
      if (stop.hostId !== hostId) continue;
      stop.delivered = false;
      this.owe(hostId, stop.runId, stop.launchId, stop.forced);
    }
  }

  /** The Host is on a new connection: sends what it is owed. One that cannot leave stays owed and holds up none of the others. */
  reconnected(hostId: string): void {
    // One connection can replace another that never closed.
    this.disconnected(hostId);
    for (const [launchId, { runId, force }] of [...this.owed.get(hostId) ?? []]) {
      const delivered = this.deliver(hostId, runId, launchId, force);
      const stop = this.active.get(stopKey(hostId, runId, launchId));
      if (stop) stop.delivered = delivered;
    }
  }

  /** Drops what a revoked Host was owed. */
  forget(hostId: string): void {
    this.owed.delete(hostId);
  }

  /** Every signal leaves through here, so none is lost unrecorded. */
  private deliver(hostId: string, runId: string, launchId: string, force: boolean): boolean {
    if (!this.signal(hostId, runId, launchId, force)) {
      this.owe(hostId, runId, launchId, force);
      return false;
    }
    if (force || !this.owed.get(hostId)?.get(launchId)?.force) this.paid(hostId, launchId);
    return true;
  }

  /** Nothing is owed for this launch any more. */
  private paid(hostId: string, launchId: string): void {
    const owed = this.owed.get(hostId);
    if (owed?.delete(launchId) && !owed.size) this.owed.delete(hostId);
  }

  private owe(hostId: string, runId: string, launchId: string, force: boolean): void {
    if (this.revoked(hostId)) return;
    const owed = this.owed.get(hostId) ?? new Map<string, { runId: string; force: boolean }>();
    const before = owed.get(launchId);
    if (before && (before.force || !force)) return;
    // One that became forced counts from when it did.
    owed.delete(launchId);
    owed.set(launchId, { runId, force });
    if (owed.size > MAX_OWED_STOPS_PER_HOST) owed.delete([...owed].find(([, stop]) => !stop.force)?.[0] ?? owed.keys().next().value!);
    this.owed.set(hostId, owed);
  }

  /** Hands the Host the stop's current signal, or ends the stop: nobody waits for an answer to a signal that did not leave. */
  private send(stop: LaunchStop): void {
    stop.delivered = this.deliver(stop.hostId, stop.runId, stop.launchId, stop.forced);
    if (!stop.delivered) stop.settle({ confirmed_exit: false });
  }

  private open(hostId: string, runId: string, launchId: string, forced: boolean): LaunchStop {
    const key = stopKey(hostId, runId, launchId);
    let resolve!: (outcome: LaunchStopOutcome) => void;
    const outcome = new Promise<LaunchStopOutcome>(done => { resolve = done; });
    const stop: LaunchStop = {
      hostId, runId, launchId, outcome, released: new Set(), forced, delivered: false, timer: undefined,
      settle: ({ confirmed_exit, released = false }) => {
        if (this.active.get(key) !== stop) return;
        this.active.delete(key);
        clearTimeout(stop.timer);
        resolve({ confirmed_exit, force_kill_escalated: stop.forced, released });
      },
    };
    this.active.set(key, stop);
    return stop;
  }

  private wait(stop: LaunchStop, ms: number, elapsed: () => void = stop.forced ? () => stop.settle({ confirmed_exit: false }) : () => { void this.escalate(stop); }): void {
    clearTimeout(stop.timer);
    stop.timer = setTimeout(elapsed, ms);
    stop.timer.unref?.();
  }

  private async escalate(stop: LaunchStop): Promise<void> {
    if (stop.released.size) {
      // The reading is bounded too, and one that fails says nothing: the Host may still hold the launch.
      this.wait(stop, STOP_FORCED_MS, () => this.force(stop));
      const readings = await Promise.all([...stop.released].map(async read => { try { return await read(); } catch { return false; } }));
      if (readings.includes(true)) return stop.settle({ confirmed_exit: true, released: true });
    }
    this.force(stop);
  }

  private force(stop: LaunchStop): void {
    if (stop.forced || this.active.get(stopKey(stop.hostId, stop.runId, stop.launchId)) !== stop) return;
    stop.forced = true;
    this.wait(stop, STOP_FORCED_MS);
    this.send(stop);
  }
}

const stopKey = (hostId: string, runId: string, launchId: string) => `${hostId}\u0000${runId}\u0000${launchId}`;
