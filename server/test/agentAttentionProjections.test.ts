import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireAttentionSnapshotCache, PROJECTION_KEPT_MS, PROJECTIONS_KEPT_RUNS } from "../src/modules/agentAttention/viewerProjections.js";
import type { AttentionSnapshotCache } from "../src/modules/agentAttention/snapshot.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";

/** How long a viewer's projection is kept (`.agent/modules/agent-attention.md`). What it may answer is the snapshot suites' to prove. */
const pool = () => ({ query: vi.fn() }) as unknown as Queryable;
const built = (runs: number) => ({ facts: { runs: Array(runs) } }) as unknown as AttentionSnapshotCache["current"];
/** As the durable summary brings it back: without the sources, but with its size. */
const restored = (bytes: number) => ({ restoredBytes: bytes }) as unknown as AttentionSnapshotCache["current"];
/** Somebody read this projection, and was its last reader. */
const leaving = (db: Queryable, viewer: string, current: AttentionSnapshotCache["current"]) => {
  const reader = acquireAttentionSnapshotCache(db, viewer);
  reader.cache.current = current;
  reader.release();
  return reader.cache;
};
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("keeping a viewer's projection", () => {
  it("is one for all readers of a viewer on one pool, and never another viewer's or pool's", () => {
    const db = pool(), readers = [acquireAttentionSnapshotCache(db, "avery"), acquireAttentionSnapshotCache(db, "avery")];
    expect(readers[0]!.cache).toBe(readers[1]!.cache);
    expect(acquireAttentionSnapshotCache(db, "blair").cache).not.toBe(readers[0]!.cache);
    expect(acquireAttentionSnapshotCache(pool(), "avery").cache).not.toBe(readers[0]!.cache);
  });

  it("counts turns from the first reader as long as it is kept, and keeps no turn's answer once nobody waits for it", () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const db = pool(), first = acquireAttentionSnapshotCache(db, "avery");
    first.cache.current = built(10);
    first.cache.turn = { number: 3, baseline: "b", read: Promise.resolve({} as never) };
    vi.advanceTimersByTime(1000);
    const second = acquireAttentionSnapshotCache(db, "avery");
    expect(second.since).toBe(first.since);
    second.release();
    expect(first.cache.turn).toBeDefined();
    first.release();
    vi.advanceTimersByTime(PROJECTION_KEPT_MS - 1);
    const back = acquireAttentionSnapshotCache(db, "avery");
    expect([back.cache.current, back.cache.turn, back.since]).toEqual([first.cache.current, undefined, first.since]);
    back.release();
    vi.advanceTimersByTime(PROJECTION_KEPT_MS);
    // A new projection, and its turns, start together.
    expect(acquireAttentionSnapshotCache(db, "avery").since).toBeGreaterThan(first.since);
  });

  it("outlives the last reader for a while, counted from when that one left", () => {
    const db = pool(), first = acquireAttentionSnapshotCache(db, "avery"), second = acquireAttentionSnapshotCache(db, "avery");
    first.cache.current = built(10);
    first.release();
    vi.advanceTimersByTime(PROJECTION_KEPT_MS * 2);
    second.release();
    vi.advanceTimersByTime(PROJECTION_KEPT_MS - 1);
    const back = acquireAttentionSnapshotCache(db, "avery");
    expect(back.cache).toBe(first.cache);
    // Connected again: the time that was running does not end it.
    vi.advanceTimersByTime(PROJECTION_KEPT_MS);
    expect(acquireAttentionSnapshotCache(db, "avery").cache).toBe(first.cache);
  });

  it("is gone afterwards without anybody asking, and holds no timer", () => {
    const db = pool(), reader = acquireAttentionSnapshotCache(db, "avery");
    reader.cache.current = built(10);
    reader.release();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(PROJECTION_KEPT_MS);
    expect(vi.getTimerCount()).toBe(0);
    expect(acquireAttentionSnapshotCache(db, "avery").cache).not.toBe(reader.cache);
  });

  it("shares one bound among everybody who left, dropping whoever left first and never a connected viewer's", () => {
    const db = pool();
    const leave = (viewer: string, runs: number) => leaving(db, viewer, built(runs));
    const connected = acquireAttentionSnapshotCache(db, "connected");
    connected.cache.current = built(PROJECTIONS_KEPT_RUNS);
    const first = leave("first", PROJECTIONS_KEPT_RUNS / 2), second = leave("second", PROJECTIONS_KEPT_RUNS / 2), third = leave("third", 1);
    const held = (viewer: string) => { const reader = acquireAttentionSnapshotCache(db, viewer); return reader.cache; };
    expect([held("third"), held("second")]).toEqual([third, second]);
    expect(held("second")).toBe(second);
    expect(held("first")).not.toBe(first);
    expect(held("connected")).toBe(connected.cache);
    // One too large for the bound, or that nobody ever built, is not kept at all.
    const large = leave("large", PROJECTIONS_KEPT_RUNS + 1), unbuilt = leaving(db, "unbuilt", undefined);
    expect(held("large")).not.toBe(large);
    expect(held("unbuilt")).not.toBe(unbuilt);
  });

  it("keeps one restored from its summary as long, by the size of that", () => {
    const db = pool(), half = PROJECTIONS_KEPT_RUNS / 2 * 3072;
    const reader = acquireAttentionSnapshotCache(db, "early");
    const early = leaving(db, "early", restored(1024));
    reader.release();
    vi.advanceTimersByTime(PROJECTION_KEPT_MS - 1);
    expect(acquireAttentionSnapshotCache(db, "early").cache).toBe(early);
    const [first, second, third] = [leaving(db, "first", restored(half)), leaving(db, "second", restored(half)), leaving(db, "third", built(1))];
    const back = (viewer: string) => acquireAttentionSnapshotCache(db, viewer).cache;
    expect(back("third")).toBe(third);
    expect(back("second")).toBe(second);
    expect(back("first")).not.toBe(first);
    vi.advanceTimersByTime(PROJECTION_KEPT_MS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([["without a Run", built(0)], ["from an empty summary", restored(200)]])("takes something of the bound for every one, also %s, so their number is bounded too", (_, empty) => {
    for (const [others, stays] of [[2, true], [3, false]] as const) {
      const db = pool(), large = leaving(db, "large", built(PROJECTIONS_KEPT_RUNS - 2));
      for (let i = 0; i < others; i++) leaving(db, `viewer ${i}`, empty);
      expect(acquireAttentionSnapshotCache(db, "large").cache === large).toBe(stays);
    }
  });
});
