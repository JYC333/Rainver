import { AgentAttentionQuerySchema } from "@rainver/protocol";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sharedHostConnectionRegistry } from "../src/modules/hosts/connectionRegistry.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";
import { changeReadState } from "../src/modules/agentAttention/readStateService.js";
import { AgentAttentionRepository } from "../src/modules/agentAttention/repository.js";
import { acquireAttentionSnapshotCache } from "../src/modules/agentAttention/viewerProjections.js";
import { attentionBaseline, readAttentionPage, readAttentionSnapshot, type AttentionSnapshotCache } from "../src/modules/agentAttention/snapshot.js";
import { conversationIntegrationSummaries } from "../src/modules/projectFolders/workspaceIntegrationSummary.js";
import { seedAttentionRun, seedReplies } from "./support/agentAttentionSeeds.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename, { max: 5 });
const space = randomUUID(), project = randomUUID();
/** Another person in every test: a projection outlives its readers. */
let user: string;
let run: string;
let baseline: string;
let cache: AttentionSnapshotCache;
const read = () => readAttentionSnapshot(db.pool, user, baseline, cache);

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["users", "spaces"], { cascade: true });
  user = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner: user, project });
  run = await seedAttentionRun(db.pool, { space, owner: user });
  baseline = await attentionBaseline(db.pool, user);
  cache = {};
});

async function anotherSpace() {
  const other = { space: randomUUID(), owner: randomUUID(), project: randomUUID() };
  await seedSpaceOwnerProject(db.pool, other);
  const id = await seedAttentionRun(db.pool, other);
  const baseline = await attentionBaseline(db.pool, other.owner);
  const cache: AttentionSnapshotCache = {};
  return { ...other, run: id, read: () => readAttentionSnapshot(db.pool, other.owner, baseline, cache) };
}

describe("transactional Attention source invalidation", () => {
  it("reuses the build after unrelated writes and telemetry, then drops it for a status change and revocation", async ctx => {
    if (!db.available) return ctx.skip();
    const initial = await read();
    const writer = await db.pool.connect();
    try {
      await writer.query("BEGIN");
      // Other domain, same source table, zero matched rows, and a non-completion log event.
      await writer.query("UPDATE users SET updated_at=now() WHERE id=$1", [user]);
      await writer.query("UPDATE runs SET updated_at=now(),output_json=jsonb_build_object('tokens',42) WHERE id=$1", [run]);
      await writer.query("UPDATE run_attempts SET last_activity_at=now() WHERE run_id=$1", [run]);
      await writer.query("UPDATE projects SET name=name WHERE false");
      await writer.query(`INSERT INTO run_events(id,space_id,run_id,event_index,event_type,status,metadata_json,created_at)
        VALUES(gen_random_uuid(),$1,$2,0,'warning','succeeded','{}',now())`, [space,run]);
      await writer.query("COMMIT");
    } finally { writer.release(); }
    const unchanged = await read();
    expect(unchanged.signals).toBe(initial.signals);
    await db.pool.query("UPDATE run_events SET event_type='chat_completed' WHERE run_id=$1", [run]);
    const completed = await read();
    expect(completed.signals).not.toBe(initial.signals);
    await db.pool.query("UPDATE runs SET status='running' WHERE id=$1", [run]);
    expect((await read()).page.counts.working).toBe(1);
    await db.pool.query("UPDATE space_memberships SET status='revoked' WHERE space_id=$1 AND user_id=$2", [space,user]);
    const removed = await read();
    expect(removed.page.items).toEqual([]);
    expect(removed.signals.size).toBe(0);
  });

  it("keeps another Space's messages outside the cache and updates visibility on joining, leaving and losing the last membership", async ctx => {
    if (!db.available) return ctx.skip();
    const other = await anotherSpace(), session = randomUUID(), membership = randomUUID();
    await db.pool.query("UPDATE runs SET visibility='space_shared',access_level='full',instructed_by_user_id=$2 WHERE id=$1", [other.run,user]);
    await db.pool.query("INSERT INTO sessions(id,space_id,user_id,status,created_at,updated_at) VALUES($1,$2,$3,'active',now(),now())",
      [session,other.space,other.owner]);
    const before = await read();
    const priorReaderVersion = async () => (await db.pool.query(`SELECT
      COALESCE(string_agg(backend_slot || ':' || transaction_id, ',' ORDER BY backend_slot),'') AS revision
      FROM public.agent_attention_source_revisions`)).rows[0].revision;
    const legacy = await priorReaderVersion();
    await db.pool.query(`INSERT INTO messages(id,space_id,session_id,user_id,role,content,path_depth,branch_path,created_at)
      SELECT gen_random_uuid(),$1,$2,$3,'user',i::text,i,'/',now() FROM generate_series(1,64) i`,
      [other.space,session,other.owner]);
    expect((await read()).signals).toBe(before.signals);
    expect(await priorReaderVersion()).not.toBe(legacy);
    await db.pool.query(`INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at)
      VALUES($1,$2,$3,'member','active',now(),now())`, [membership,other.space,user]);
    const joined = await read();
    expect(joined.page.items.map(item => item.identity.source_id)).toContain(other.run);
    await db.pool.query("DELETE FROM space_memberships WHERE id=$1", [membership]);
    const left = await read();
    expect(left.page.items.map(item => item.identity.source_id)).toEqual([run]);
    await db.pool.query("UPDATE space_memberships SET status='revoked' WHERE space_id=$1 AND user_id=$2", [space,user]);
    const none = await read();
    expect(none.page.items).toEqual([]);
    await db.pool.query("UPDATE agents SET name='Other agent' WHERE space_id=$1", [other.space]);
    expect((await read()).signals).toBe(none.signals);
  });

  it("marks both Spaces of moved rows for bulk transitions and filtered Run events", async ctx => {
    if (!db.available) return ctx.skip();
    const other = await anotherSpace(), agent = randomUUID(), event = randomUUID();
    await db.pool.query(`INSERT INTO agents(id,space_id,owner_user_id,name,status,agent_kind,visibility,access_level,created_at,updated_at)
      VALUES($1,$2,$3,'Independent','active','standard','space_shared','full',now(),now())`, [agent,space,user]);
    await db.pool.query(`INSERT INTO run_events(id,space_id,run_id,event_index,event_type,status,metadata_json,created_at)
      VALUES($1,$2,$3,900,'chat_completed','succeeded','{}',now())`, [event,space,run]);
    const a = await read(), b = await other.read();
    await db.pool.query("UPDATE agents SET space_id=$2 WHERE id=$1", [agent,other.space]);
    const movedAgentA = await read(), movedAgentB = await other.read();
    expect(movedAgentA.signals).not.toBe(a.signals);
    expect(movedAgentB.signals).not.toBe(b.signals);
    await db.pool.query("UPDATE run_events SET space_id=$2,run_id=$3 WHERE id=$1", [event,other.space,other.run]);
    expect((await read()).signals).not.toBe(movedAgentA.signals);
    expect((await other.read()).signals).not.toBe(movedAgentB.signals);
  });

  it("invalidates a personal reading decision only for its viewer", async ctx => {
    if (!db.available) return ctx.skip();
    const other = await anotherSpace();
    await db.pool.query(`INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at)
      VALUES(gen_random_uuid(),$1,$2,'member','active',now(),now())`, [space,other.owner]);
    const own = await read(), member = await other.read(), item = own.page.items[0]!;
    const state = item.read_states[0]!;
    await changeReadState(db.pool, user, { space_id: space, identity: item.identity,
      subject: state.subject, state_version: state.state_version, action: "read" });
    const updated = await read();
    expect(updated.unread_count).toBe(0);
    expect(updated.signals).not.toBe(own.signals);
    expect((await other.read()).signals).toBe(member.signals);
  });

  it("shares HTTP pages with the stream, refreshing decisions alone until a source or permission changes", async ctx => {
    if (!db.available) return ctx.skip();
    await seedAttentionRun(db.pool, { space, owner: user });
    const reader = acquireAttentionSnapshotCache(db.pool, user);
    const page = (params = {}) => readAttentionPage(db.pool, user, AgentAttentionQuerySchema.parse(params));
    try {
      const initial = await readAttentionSnapshot(db.pool, user, baseline, reader.cache);
      const item = initial.page.items[0]!, state = item.read_states[0]!;
      const builds = vi.spyOn(AgentAttentionRepository.prototype, "facts");
      try {
        expect((await page()).items).toEqual(initial.page.items);
        const first = await page({ limit: 1, space_id: space });
        const next = await page({ limit: 1, space_id: space, cursor: first.next_cursor });
        expect(next.items[0]!.work_key).not.toBe(first.items[0]!.work_key);
        expect(builds).not.toHaveBeenCalled();
        await changeReadState(db.pool, user, {space_id: space, identity: item.identity,
          subject: state.subject, state_version: state.state_version, action: "read"});
        builds.mockClear();
        expect((await page()).items).toHaveLength(1);
        expect((await page({view:"history"})).items.find(i => i.work_key === item.work_key)?.unread).toBe(false);
        expect((await readAttentionSnapshot(db.pool, user)).unread_count).toBe(1);
        expect(builds).not.toHaveBeenCalled();
        await db.pool.query("UPDATE space_memberships SET status='revoked' WHERE user_id=$1", [user]);
        expect((await page({view:"history"})).items).toEqual([]);
        expect(builds).toHaveBeenCalledTimes(1);
      } finally { builds.mockRestore(); }
    } finally { reader.release(); }
  });

  it("restores eligible pages and all signals after disconnect, rejects expired, read-changed or revoked summaries", async ctx => {
    if (!db.available) return ctx.skip();
    const other = await seedAttentionRun(db.pool, {space, owner: user, status: "running"});
    const initial = await read();
    const cold = () => readAttentionSnapshot(db.pool, user, baseline, {});
    const builds = vi.spyOn(AgentAttentionRepository.prototype, "facts");
    try {
      const restored = await cold();
      expect(restored.page).toEqual({ ...initial.page, as_of: restored.page.as_of });
      expect(restored.version).toBe(initial.version);
      expect(restored.signals).toEqual(initial.signals);
      expect(restored.unread_count).toBe(initial.unread_count);
      const filtered = await readAttentionPage(db.pool, user, AgentAttentionQuerySchema.parse({scope:"all_visible", group:"working"}));
      expect(filtered.items.map(item => item.identity.source_id)).toEqual([other]);
      expect(builds).not.toHaveBeenCalled();
      await db.pool.query("UPDATE agent_attention_work_summaries SET valid_until=now() WHERE user_id=$1", [user]);
      expect((await cold()).version).toBe(initial.version);
      expect(builds).toHaveBeenCalledTimes(1);

      const item = initial.page.items.find(work => work.identity.source_id === run)!;
      const state = item.read_states[0]!;
      await changeReadState(db.pool, user, { space_id: space, identity: item.identity, subject: state.subject,
        state_version: state.state_version, action: "read" });
      const changed = await cold();
      expect(changed.unread_count).toBe(0);
      expect(changed.page.items.map(item => item.identity.source_id)).toEqual([other]);
      const history = await readAttentionPage(db.pool, user, AgentAttentionQuerySchema.parse({view:"history"}));
      expect(history.items).toHaveLength(2);
      await db.pool.query("UPDATE space_memberships SET status='revoked' WHERE user_id=$1", [user]);
      expect((await cold()).page.items).toEqual([]);
    } finally { builds.mockRestore(); }
  });

  it("refreshes just the changed Run and falls back on a writer gap or any broader change in the same transaction", async ctx => {
    if (!db.available) return ctx.skip();
    const second = await seedAttentionRun(db.pool, {space, owner: user});
    await read();
    const unchanged = cache.current!.works.find(item => item.identity.source_id === second)!;
    const writer = await db.pool.connect();
    const builds = vi.spyOn(AgentAttentionRepository.prototype, "facts");
    const rename = "UPDATE agents SET name=$2 WHERE id=(SELECT agent_id FROM runs WHERE id=$1)";
    try {
      await writer.query("BEGIN");
      await writer.query("UPDATE runs SET status='running' WHERE id=$1", [run]);
      await writer.query("UPDATE run_attempts SET ended_at=NULL WHERE run_id=$1", [run]);
      await writer.query("COMMIT");
      expect((await read()).page.counts.working).toBe(1);
      expect(builds).toHaveBeenCalledTimes(1);
      expect(builds.mock.calls[0]![3]?.selectedRunIds).toEqual([run]);
      expect(cache.current!.works.find(item => item.identity.source_id === second)).toBe(unchanged);
      // An independently rebuilt snapshot must agree even on the version,
      // signal identities and non-displayed children.
      const incremental = await read();
      await db.pool.query("DELETE FROM agent_attention_work_summaries WHERE user_id=$1", [user]);
      const full = await readAttentionSnapshot(db.pool, user, baseline, {});
      expect(incremental.version).toBe(full.version);
      expect(incremental.signals).toEqual(full.signals);
      expect(incremental.page.items).toEqual(full.page.items);
      // A reader missing the preceding broad commit on this slot cannot
      // use the latest progress hint, even when only one Run is named.
      await writer.query(rename, [second, "Missed source"]);
      await writer.query("UPDATE runs SET status='failed' WHERE id=$1", [run]);
      const skipped = await read();
      expect(skipped.page.items.find(i => i.identity.source_id === second)?.runs[0]?.agent_name).toBe("Missed source");
      expect(builds.mock.calls.at(-1)![3]?.selectedRunIds).toBeUndefined();
      for (const broadFirst of [true, false]) {
        const label = broadFirst ? "Before" : "After";
        await writer.query("BEGIN");
        if (broadFirst) await writer.query(rename, [second, label]);
        await writer.query("UPDATE runs SET ended_at=now() WHERE id=$1", [run]);
        if (!broadFirst) await writer.query(rename, [second, label]);
        await writer.query("COMMIT");
        expect((await read()).page.items.find(i => i.identity.source_id === second)?.runs[0]?.agent_name).toBe(label);
        expect(builds.mock.calls.at(-1)![3]?.selectedRunIds).toBeUndefined();
      }
      await writer.query("UPDATE runs SET status='running' WHERE id=ANY($1::varchar[])", [[run,second]]);
      expect((await read()).page.counts.working).toBe(2);
      expect(builds.mock.calls.at(-1)![3]?.selectedRunIds).toBeUndefined();
    } finally {
      builds.mockRestore();
      await writer.query("ROLLBACK");
      writer.release();
    }
  });

  it("shares one build across overlapping readers even with another domain committing between them", async ctx => {
    if (!db.available) return ctx.skip();
    let begin!: () => void, finish!: () => void;
    const entered = new Promise<void>(resolve => { begin = resolve; });
    const proceed = new Promise<void>(resolve => { finish = resolve; });
    const facts = AgentAttentionRepository.prototype.facts;
    const builds = vi.spyOn(AgentAttentionRepository.prototype, "facts").mockImplementation(async function(this: AgentAttentionRepository, ...args) {
      begin(); await proceed;
      return facts.apply(this, args);
    });
    try {
      const a = read();
      await entered;
      await db.pool.query("UPDATE users SET updated_at=now() WHERE id=$1", [user]);
      const b = read();
      finish();
      const [first,second] = await Promise.all([a,b]);
      expect(first.signals).toBe(second.signals);
      expect(builds).toHaveBeenCalledTimes(1);
    } finally { finish(); builds.mockRestore(); }
  });

  /** Holds the first build inside its own transaction until `release`. */
  function holdFirstBuild(fail = false) {
    let begin!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { begin = resolve; });
    const proceed = new Promise<void>(resolve => { release = resolve; });
    const facts = AgentAttentionRepository.prototype.facts;
    const builds = vi.spyOn(AgentAttentionRepository.prototype, "facts");
    builds.mockImplementationOnce(async function(this: AgentAttentionRepository, ...args) {
      begin(); await proceed;
      if (fail) throw new Error("build interrupted");
      return facts.apply(this, args);
    });
    return { entered, release, builds };
  }
  /** Every joined reader has ended its transaction: only the builder still has a connection. */
  const onlyBuilderConnected = () => vi.waitFor(() => {
    expect(db.pool.waitingCount).toBe(0);
    expect(db.pool.totalCount - db.pool.idleCount).toBe(1);
  });

  it("holds no connection while many readers wait for one build, then rechecks a revocation made meanwhile", async ctx => {
    if (!db.available) return ctx.skip();
    const { entered, release, builds } = holdFirstBuild();
    try {
      const builder = read();
      await entered;
      const waiting = Promise.all(Array.from({ length: 20 }, () => read()));
      await onlyBuilderConnected();
      await db.pool.query("UPDATE space_memberships SET status='revoked' WHERE user_id=$1", [user]);
      release();
      // The builder answers from the snapshot it opened before the revocation.
      expect((await builder).page.items).toHaveLength(1);
      for (const result of await waiting) {
        expect(result.page.items).toEqual([]);
        expect(result.signals.size).toBe(0);
      }
      expect(builds).toHaveBeenCalledTimes(2);
    } finally { release(); builds.mockRestore(); }
  });

  it("rechecks a live workspace wait that changed while a reader waited for the build", async ctx => {
    if (!db.available) return ctx.skip();
    await db.pool.query("UPDATE runs SET status='running' WHERE id=$1", [run]);
    const waits = vi.spyOn(sharedHostConnectionRegistry, "isWaitingForWorkspace").mockReturnValue(false);
    // Everything after the facts is synchronous up to the page query, so change the wait there.
    const page = AgentAttentionRepository.prototype.pageWithSignals;
    const { entered, release, builds } = holdFirstBuild();
    const paging = vi.spyOn(AgentAttentionRepository.prototype, "pageWithSignals")
      .mockImplementationOnce(async function(this: AgentAttentionRepository, ...args) {
        waits.mockReturnValue(true);
        return page.apply(this, args);
      });
    try {
      const builder = read();
      await entered;
      const joined = read();
      await onlyBuilderConnected();
      release();
      expect((await builder).page.items[0]!.runs[0]!.blocked_on).toBeNull();
      expect((await joined).page.items[0]!.runs[0]!.blocked_on).toBe("workspace");
      expect(builds).toHaveBeenCalledTimes(1);
    } finally { release(); builds.mockRestore(); paging.mockRestore(); waits.mockRestore(); }
  });

  it("lets waiting readers rebuild after the build they joined fails", async ctx => {
    if (!db.available) return ctx.skip();
    const { entered, release, builds } = holdFirstBuild(true);
    try {
      const builder = read();
      const failure = expect(builder).rejects.toThrow("build interrupted");
      await entered;
      const waiting = Promise.all(Array.from({ length: 8 }, () => read()));
      await onlyBuilderConnected();
      release();
      await failure;
      for (const result of await waiting) expect(result.page.items).toHaveLength(1);
      expect(builds).toHaveBeenCalledTimes(2);
    } finally { release(); builds.mockRestore(); }
  });

  it("keeps a caller's transaction and snapshot open while it waits for a build", async ctx => {
    if (!db.available) return ctx.skip();
    const caller = await db.pool.connect();
    const { entered, release, builds } = holdFirstBuild();
    try {
      await caller.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      const began = (await caller.query("SELECT transaction_timestamp()::text AS at")).rows[0].at;
      const builder = read();
      await entered;
      const joined = readAttentionSnapshot(caller, user, baseline, cache);
      await db.pool.query("UPDATE space_memberships SET status='revoked' WHERE user_id=$1", [user]);
      release();
      await builder;
      // The caller pinned its snapshot before the revocation and keeps reading it.
      expect((await joined).page.items).toHaveLength(1);
      expect((await caller.query("SELECT transaction_timestamp()::text AS at")).rows[0].at).toBe(began);
      expect((await read()).page.items).toEqual([]);
    } finally {
      release(); builds.mockRestore();
      await caller.query("ROLLBACK"); caller.release();
    }
  });

  it("reuses untouched works for a reading decision or a hidden Run, and still equals a full rebuild", async ctx => {
    if (!db.available) return ctx.skip();
    const second = await seedAttentionRun(db.pool, {space, owner: user}), hidden = await seedAttentionRun(db.pool, {space, owner: user});
    const owner = (await anotherSpace()).owner;
    await db.pool.query("UPDATE runs SET owner_user_id=$2,visibility='private' WHERE id=$1", [hidden, owner]);
    await read();
    const work = (id: string) => cache.current!.projections!.get(`${space}:run:${id}`)?.item;
    const decide = async (id: string, action: "read" | "unread", state_version: number) => {
      const item = work(id)!;
      await changeReadState(db.pool, user, { space_id: space, identity: item.identity, subject: item.read_states[0]!.subject, state_version, action });
    };
    const equalsFullRebuild = async () => {
      const incremental = await read();
      await db.pool.query("DELETE FROM agent_attention_work_summaries WHERE user_id=$1", [user]);
      const full = await readAttentionSnapshot(db.pool, user, baseline, {});
      expect(incremental.version).toBe(full.version);
      expect(incremental.signals).toEqual(full.signals);
      expect(incremental.unread_count).toBe(full.unread_count);
      expect(incremental.page.items).toEqual(full.page.items);
    };
    expect(work(hidden)).toBeUndefined();
    const untouched = work(second);
    await decide(run, "read", 0);
    const builds = vi.spyOn(AgentAttentionRepository.prototype, "facts");
    try {
      expect((await read()).unread_count).toBe(1);
      expect(builds).not.toHaveBeenCalled();
      expect(work(second)).toBe(untouched);
      await equalsFullRebuild();

      // A decision and one Run's progress between two polls.
      await decide(run, "unread", 1);
      await db.pool.query("UPDATE runs SET status='failed' WHERE id=$1", [second]);
      builds.mockClear();
      expect((await read()).unread_count).toBe(2);
      expect(builds.mock.calls.map(call => call[3]?.selectedRunIds)).toEqual([[second]]);
      await equalsFullRebuild();

      // Withdrawing a stored decision restores the default.
      await db.pool.query("DELETE FROM agent_attention_read_states WHERE user_id=$1", [user]);
      await equalsFullRebuild();

      const kept = work(second);
      await db.pool.query("UPDATE runs SET status='failed' WHERE id=$1", [hidden]);
      builds.mockClear();
      expect((await read()).page.items).toHaveLength(2);
      expect(builds.mock.calls.map(call => call[3]?.selectedRunIds)).toEqual([[hidden]]);
      expect(work(second)).toBe(kept);
      await equalsFullRebuild();

      // Sharing it is a broad change; the next read loads it with its lineage.
      await db.pool.query("UPDATE runs SET visibility='space_shared' WHERE id=$1", [hidden]);
      await read();
      expect(work(hidden)).toBeDefined();
      await equalsFullRebuild();
    } finally { builds.mockRestore(); }
  });

  it("loads only the Runs that differ on a broad change, under every access rule, and still equals a full rebuild", async ctx => {
    if (!db.available) return ctx.skip();
    const second = await seedAttentionRun(db.pool, {space, owner: user}), bystander = await seedAttentionRun(db.pool, {space, owner: user}), other = (await anotherSpace()).owner;
    const rename = (name: string) => db.pool.query("UPDATE agents SET name=$2 WHERE id=(SELECT agent_id FROM runs WHERE id=$1)", [second, name]);
    await read();
    const loads = vi.spyOn(AgentAttentionRepository.prototype, "facts");
    const work = (id: string) => cache.current!.projections!.get(`${space}:run:${id}`)?.item;
    const kept = work(bystander), fact = (id: string) => cache.current!.facts!.runs.find(item => item.id === id);
    const keptFact = fact(bystander);
    const steps: [string, () => Promise<unknown>][] = [
      ["a changed name", () => rename("Renamed")],
      ["a new lineage", () => db.pool.query("UPDATE runs SET parent_run_id=$2 WHERE id=$1", [second, run])],
      ["a dependency", () => db.pool.query("UPDATE runs SET status='waiting_for_dependency',ended_at=NULL,output_json=jsonb_build_object('waiting_for_results',jsonb_build_object('scope','runs','depends_on_run_ids',jsonb_build_array($2::text))) WHERE id=$1", [second, run])],
      ["a parent and dependency hidden from the viewer", () => db.pool.query("UPDATE runs SET owner_user_id=$2,visibility='private' WHERE id=$1", [run, other])],
      ["both visible again", () => db.pool.query("UPDATE runs SET visibility='space_shared' WHERE id=$1", [run])],
      ["a finished Run", () => db.pool.query("UPDATE runs SET status='failed',ended_at=now(),output_json=NULL WHERE id=$1", [second])],
    ];
    try {
      for (const [label, change] of steps) {
        await change();
        await rename(`After ${label}`);
        loads.mockClear();
        const incremental = await read();
        expect(loads.mock.calls.map(call => call[3]?.previousRuns?.length), label).toEqual([expect.any(Number)]);
        if (label.startsWith("a dependency")) expect(fact(second)!.dependency_run_ids).toEqual([run]);
        if (label.includes("hidden")) {
          expect(fact(second)!.dependency_run_ids).toEqual([]);
          expect(work(run)).toBeUndefined();
          expect(work(second)!.runs[0]!.parent_run_id).toBeNull();
        }
        if (label.includes("again")) expect(fact(second)!.dependency_run_ids).toEqual([run]);
        const full = await readAttentionSnapshot(db.pool, user, baseline, {});
        expect(incremental.version, label).toBe(full.version);
        expect(incremental.signals, label).toEqual(full.signals);
        expect(incremental.page.items, label).toEqual(full.page.items);
        expect([work(bystander) === kept, fact(bystander) === keptFact], label).toEqual([true, true]);
      }
      await db.pool.query("UPDATE space_memberships SET status='revoked' WHERE user_id=$1", [user]);
      expect((await read()).page.items).toEqual([]);
      expect(cache.current!.facts!.runs).toEqual([]);
    } finally { loads.mockRestore(); }
  });

  it("stores the durable summary for the first build, then only for a projection that lasts", async ctx => {
    if (!db.available) return ctx.skip();
    const stored = async () => (await db.pool.query<{ at: string }>(
      "SELECT read_at_us::text AS at FROM agent_attention_work_summaries WHERE user_id=$1", [user])).rows[0]?.at;
    await read();
    const first = await stored();
    expect(first).toBeDefined();
    await db.pool.query("UPDATE runs SET status='running' WHERE id=$1", [run]);
    await read();
    expect(await stored()).toBe(first);
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => start + 31_000);
    const builds = vi.spyOn(AgentAttentionRepository.prototype, "facts");
    try {
      await read();
      const settled = await stored();
      expect(settled).not.toBe(first);
      await read();
      expect(await stored()).toBe(settled);
      expect((await readAttentionSnapshot(db.pool, user, baseline, {})).page.counts.working).toBe(1);
      expect(builds).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); builds.mockRestore(); }
  });

  it("observes writers that commit out of transaction-ID order and leaves a rolled-back mutation invisible", async ctx => {
    if (!db.available) return ctx.skip();
    const [first,second] = await Promise.all([db.pool.connect(), db.pool.connect()]);
    try {
      const original = await read();
      await first.query("BEGIN");
      await first.query("UPDATE agents SET name='Earlier writer' WHERE id=(SELECT agent_id FROM runs WHERE id=$1)", [run]);
      await second.query("BEGIN");
      await second.query("UPDATE runs SET status='running' WHERE id=$1", [run]);
      const slot = async (client: typeof first) => (await client.query("SELECT public.rainver_projection_writer_slot() AS id")).rows[0].id;
      expect(await slot(first)).not.toBe(await slot(second));
      expect((await read()).signals).toBe(original.signals);
      await second.query("COMMIT");
      const middle = await read();
      expect(middle.page.counts.working).toBe(1);
      await first.query("COMMIT");
      const last = await read();
      expect(last.signals).not.toBe(middle.signals);
      expect(last.page.items[0]?.runs[0]?.agent_name).toBe("Earlier writer");
      await first.query("BEGIN");
      await first.query("UPDATE runs SET status='failed' WHERE id=$1", [run]);
      await first.query("ROLLBACK");
      expect((await read()).signals).toBe(last.signals);
    } finally {
      await Promise.all([first.query("ROLLBACK"),second.query("ROLLBACK")]);
      first.release(); second.release();
    }
  });

  it("recomputes on proposal expiry without a subsequent source write", async ctx => {
    if (!db.available) return ctx.skip();
    const earlier = await db.pool.connect();
    try {
      // Repeatable read takes its visibility snapshot on its first SELECT. This transaction's
      // clock precedes the deadline; the next transaction's clock follows it, without a sleep.
      await earlier.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      const id = randomUUID();
      await db.pool.query(`INSERT INTO proposals(id,space_id,created_by_run_id,proposal_type,status,risk_level,urgency,title,
          payload_json,owner_user_id,created_at,updated_at,expires_at)
        VALUES($1,$2,$3,'memory_create','pending','low','normal','Review','{}',$4,now(),now(),clock_timestamp())`, [id,space,run,user]);
      const before = await readAttentionSnapshot(earlier, user, baseline, cache);
      expect(before.page.items[0]?.reasons.some(reason => reason.kind === "proposal")).toBe(true);
      await earlier.query("COMMIT");
      const after = await read();
      expect(after.page.items[0]?.reasons.some(reason => reason.kind === "proposal")).toBe(false);
    } finally { await earlier.query("ROLLBACK"); earlier.release(); }
  });

  it("ages a read result out of the 24-hour window and detects maintenance truncation", async ctx => {
    if (!db.available) return ctx.skip();
    const session = randomUUID();
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,status,created_at,updated_at)
      VALUES($1,$2,$3,'active',now(),now())`, [session, space, user]);
    await db.pool.query('UPDATE runs SET session_id=$2 WHERE id=$1', [run, session]);
    const earlier = await db.pool.connect();
    try {
      await earlier.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await db.pool.query(`WITH boundary AS (SELECT date_trunc('milliseconds', clock_timestamp()) - interval '24 hours' AS at)
        UPDATE runs SET created_at=boundary.at,started_at=boundary.at,ended_at=boundary.at
        FROM boundary WHERE id=$1`, [run]);
      await db.pool.query("UPDATE run_attempts a SET ended_at=r.ended_at FROM runs r WHERE r.id=$1 AND a.run_id=r.id", [run]);
      await seedReplies(db.pool, [run]);
      const item = (await read()).page.items.find(work => work.identity.source_id === session)!;
      const state = item.read_states[0]!;
      await changeReadState(db.pool, user, { space_id: space, identity: item.identity, subject: state.subject,
        state_version: state.state_version, action: 'read' });
      const before = await readAttentionSnapshot(earlier, user, baseline, cache);
      expect(before.page.items.map(item => item.identity.source_id)).toContain(session);
      await earlier.query("COMMIT");
      const after = await read();
      expect(after.page.items).toEqual([]);
      await db.pool.query("TRUNCATE public.agent_attention_source_revisions");
      const marked = await db.pool.query("SELECT count(*)::int AS count FROM public.agent_attention_source_revisions");
      expect(marked.rows[0].count).toBeGreaterThan(0);
      expect((await read()).signals).not.toBe(after.signals);
    } finally { await earlier.query("ROLLBACK"); earlier.release(); }
  });

  it("covers the base tables of the real source and authorization query plans with transactional triggers", async ctx => {
    if (!db.available) return ctx.skip();
    const queries: Array<{ sql: string; params: readonly unknown[] }> = [];
    const observed: Queryable = { async query<Row>(sql: string, params: readonly unknown[] = []) {
      queries.push({sql, params});
      const result = await db.pool.query(sql, [...params]);
      return { rows: result.rows as Row[], rowCount: result.rowCount };
    } };
    await db.pool.query("UPDATE runs SET output_json=jsonb_build_object('waiting_for_results',jsonb_build_object('depends_on_run_ids',jsonb_build_array(id))) WHERE id=$1", [run]);
    await new AgentAttentionRepository(observed).facts(user);
    await conversationIntegrationSummaries(observed, user, [[space,randomUUID()]]);
    const coverage = await db.pool.query<{ name: string; operations: number }>(
      `SELECT c.relname AS name,COALESCE(bit_or(t.tgtype::int) FILTER (WHERE t.tgenabled IN ('O','A')
           AND t.tgfoid='public.rainver_attention_source_changed()'::regprocedure),0) AS operations
       FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_trigger t ON t.tgrelid=c.oid
       WHERE n.nspname='public' AND c.relkind IN ('r','p') GROUP BY c.relname`);
    const operations = new Map(coverage.rows.map(row => [row.name,row.operations]));
    const filtered = await db.pool.query<{ name: string; columns: string[] }>(
      `SELECT c.relname AS name,array_agg(DISTINCT a.attname::text) AS columns FROM pg_trigger t
       JOIN pg_class c ON c.oid=t.tgrelid CROSS JOIN LATERAL unnest(t.tgattr::smallint[]) k(attnum)
       JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=k.attnum
       WHERE t.tgfoid='public.rainver_attention_source_changed()'::regprocedure AND t.tgtype::int & 16 = 16
       GROUP BY c.relname`);
    const watched = new Map(filtered.rows.map(row => [row.name, new Set(row.columns)]));
    const schemaColumns = await db.pool.query<{ name: string; columns: string[] }>(
      `SELECT c.relname AS name,array_agg(a.attname::text) AS columns FROM pg_class c
       JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
       WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1::text[]) GROUP BY c.relname`, [[...watched.keys()]]);
    const physical = new Map(schemaColumns.rows.map(row => [row.name,new Set(row.columns)]));
    const untracked = new Set<string>();
    const sources = new Set<string>();
    function checkColumns(expression: string, aliases: Map<string,string>) {
      for (const [,alias,column] of expression.matchAll(/\b([a-z_][a-z_0-9]*)\.([a-z_][a-z_0-9]*)\b/gi)) {
        const name = aliases.get(alias!);
        if (name && physical.get(name)?.has(column!) && !watched.get(name)!.has(column!)) untracked.add(`${name}.${column}`);
      }
    }
    function inspectPlan(root: Record<string, unknown>) {
      const aliases = new Map<string, string>();
      const expressions: string[] = [];
      function visit(node: Record<string, unknown>) {
        const name = node["Relation Name"];
        if (typeof name === "string") {
          sources.add(name);
          if (watched.has(name)) aliases.set(String(node.Alias ?? name),name);
        }
        for (const [key, value] of Object.entries(node)) {
          if (key === "Plans") for (const child of value as Record<string, unknown>[]) visit(child);
          else if (typeof value === "string") expressions.push(value);
          else if (Array.isArray(value) && key !== "Output") for (const expression of value) if (typeof expression === "string") expressions.push(expression);
        }
      }
      visit(root);
      for (const expression of expressions) checkColumns(expression, aliases);
    }
    for (const {sql,params} of queries) {
      // Also include literal source tables the planner can discard for an empty authorized input.
      for (const [,name] of sql.matchAll(/\b(?:FROM|JOIN)\s+(?:public\.)?([a-z_][a-z_0-9]*)/gi)) if (operations.has(name!)) sources.add(name!);
      // VERBOSE scan outputs can enumerate every physical column even when the parent only
      // uses two. Inspect actual source expressions for projections, and the execution plan for filters.
      const aliases = new Map<string,string>();
      for (const [,name,alias] of sql.matchAll(/\b(?:FROM|JOIN)\s+(?:public\.)?([a-z_][a-z_0-9]*)\s+(?:AS\s+)?([a-z_][a-z_0-9]*)/gi)) {
        if (watched.has(name!)) aliases.set(alias!,name!);
      }
      checkColumns(sql, aliases);
      const result = await db.pool.query("EXPLAIN (VERBOSE,COSTS OFF,FORMAT JSON) " + sql, [...params]);
      inspectPlan(result.rows[0]["QUERY PLAN"][0].Plan);
    }
    for (const name of ["runs","project_folders","content_access_grants","room_conversation_audience_members","execution_workspace_runs"]) {
      expect(sources).toContain(name);
    }
    // PostgreSQL tgtype action bits: INSERT=4 DELETE=8 UPDATE=16 TRUNCATE=32.
    expect([...sources].filter(name => ((operations.get(name) ?? 0) & 60) !== 60)).toEqual([]);
    expect([...untracked].sort()).toEqual([]);
  });
});
