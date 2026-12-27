import type { Queryable } from "../routeUtils/common.js";
import type { AttentionSnapshotCache } from "./snapshot.js";

/** How long a projection outlives its last reader: a reload, a dropped connection, a phone picked up again. */
export const PROJECTION_KEPT_MS = 5 * 60_000;
/** What all projections nobody reads may hold together, in Runs of about 3 KB. */
export const PROJECTIONS_KEPT_RUNS = 12_000;
/**
 * What one of them takes of that: the Runs it was built from, or the size of
 * the durable summary it was restored from, which takes as much memory again.
 * Never nothing, so that their number is bounded as well.
 */
const weight = ({ facts, restoredBytes = 0 }: NonNullable<AttentionSnapshotCache["current"]>) =>
  Math.max(1, facts ? facts.runs.length : Math.ceil(restoredBytes / 3072));

/** `since`: when its first reader came; every connection of the viewer counts the turns of its reads from it. */
type Entry = { cache: AttentionSnapshotCache; since: number; readers: number; leftAt: number };

/** One pool's projections by viewer, the last one used last. */
class ViewerProjections {
  private readonly viewers = new Map<string, Entry>();
  private sweep: NodeJS.Timeout | undefined;

  acquire(userId: string) {
    const entry = this.viewers.get(userId) ?? { cache: {}, since: performance.now(), readers: 0, leftAt: 0 };
    this.use(userId, entry);
    entry.readers++;
    return { cache: entry.cache, since: entry.since, release: () => {
      if (--entry.readers) return;
      // The projection is confirmed again before each use; a turn's answer is not, so it is for whoever waited for it alone.
      delete entry.cache.turn;
      entry.leftAt = Date.now();
      this.use(userId, entry);
      this.drop();
    } };
  }

  private use(userId: string, entry: Entry) { this.viewers.delete(userId); this.viewers.set(userId, entry); }

  /** Only what nobody reads: past its time, beyond the shared limit (the latest to leave stay), or never built. */
  private drop() {
    const now = Date.now();
    let held = 0, next = Infinity;
    for (const [userId, { cache, readers, leftAt }] of [...this.viewers].reverse()) {
      if (readers) continue;
      const own = cache.current ? weight(cache.current) : Infinity;
      if (now >= leftAt + PROJECTION_KEPT_MS || held + own > PROJECTIONS_KEPT_RUNS) { this.viewers.delete(userId); continue; }
      held += own;
      next = Math.min(next, leftAt + PROJECTION_KEPT_MS);
    }
    clearTimeout(this.sweep);
    this.sweep = next === Infinity ? undefined : setTimeout(() => this.drop(), next - now).unref();
  }
}

const pools = new WeakMap<Queryable, ViewerProjections>();
/**
 * The projection every reader of one viewer shares, on one pool. Sharing or
 * keeping one never authorizes anything: `readProjection` compares it with the
 * viewer's memberships and every durable input revision inside a new database
 * snapshot before each use, whoever built it and however long ago.
 */
export function acquireAttentionSnapshotCache(pool: Queryable, userId: string) {
  let viewers = pools.get(pool);
  if (!viewers) pools.set(pool, viewers = new ViewerProjections());
  return viewers.acquire(userId);
}
