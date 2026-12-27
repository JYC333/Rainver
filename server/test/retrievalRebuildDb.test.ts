import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { JobHandlerRegistry, type JobEnvelopeForHandler } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { JobWorker } from "../src/modules/jobs/worker.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { knowledgeRetrievalRegistry } from "../src/modules/knowledge/retrievalAdapter.js";
import { memoryRetrievalRegistry } from "../src/modules/memory/retrievalAdapter.js";
import { RetrievalProjectionService } from "../src/modules/retrieval/projectionService.js";
import { enqueueRetrievalReindex, registerRetrievalReindexJob, retrievalReindexJob } from "../src/modules/retrieval/reindexJob.js";
import type { RebuildOptions, RebuildProgress } from "../src/modules/retrieval/spaceRebuild.js";
import type { RetrievalObjectRef } from "../src/modules/retrieval/types.js";
import { withQueryableTransaction } from "../src/modules/routeUtils/common.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { insertKnowledgeItem } from "./support/knowledgeFixtures.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

// A Space's index is rebuilt in batches beside the people who write in it:
// nobody waits for more than one batch, and nothing is lost or left over.

const db = useTestDatabase(import.meta.filename, { max: 8 });
const BATCH = 50;
const adapter = knowledgeRetrievalRegistry.adapterFor("note")!;
const loadCanonical = adapter.loadCanonical;
let space: string, owner: string, admin: string;

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users", "jobs"], { cascade: true });
  [space, owner, admin] = [randomUUID(), randomUUID(), randomUUID()];
  await seedSpaceOwnerProject(db.pool, { space, owner, project: randomUUID(), spaceType: "team" });
  await seedSpaceMember(db.pool, { space, user: admin, role: "admin" });
});
afterEach(() => { adapter.loadCanonical = loadCanonical; vi.restoreAllMocks(); });

const identity = () => ({ spaceId: space, userId: owner });
const notes = () => new PgKnowledgeRepository(db.pool);
const projection = () => new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry);
const rebuild = (options?: RebuildOptions) => projection().reindexAll(space, options);
const doc = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const save = (id: string, body: Record<string, unknown>, tx: ConstructorParameters<typeof PgKnowledgeRepository>[0] = db.pool) => new PgKnowledgeRepository(tx).updateNote(identity(), id, body);
const createNote = async (title: string, text: string) => String((await notes().createNote(identity(), { title, content_json: doc(text) })).id);
const setText = (id: string, text: string) => db.pool.query("UPDATE notes SET plain_text=$2 WHERE object_id=$1", [id, text]);

/** Notes that link to the next one, written to the canonical tables only; their ids in the order a rebuild takes them. */
async function seedNotes(count: number): Promise<string[]> {
  const ids = Array.from({ length: count }, () => randomUUID()).sort();
  await db.pool.query(
    `INSERT INTO space_objects (id, space_id, object_type, title, visibility, owner_user_id, created_by_user_id, created_at, updated_at)
     SELECT id, $2, 'note', 'Note ' || n, 'space_shared', $3, $3, now(), now() FROM unnest($1::varchar[]) WITH ORDINALITY AS t(id, n)`, [ids, space, owner],
  );
  await db.pool.query(
    `INSERT INTO notes (object_id, space_id, status, content_json, content_format, content_schema_version, plain_text)
     SELECT id, $2, 'active', $3::jsonb, 'prosemirror_json', 1, 'Text ' || n || ' names [[Note ' || (n % $4 + 1) || ']] and [[Nothing here]]'
       FROM unnest($1::varchar[]) WITH ORDINALITY AS t(id, n)`, [ids, space, JSON.stringify(doc("text")), count],
  );
  return ids;
}

/** Every derived row of the Space, without what differs between two equal indexes. */
async function index() {
  const of = async (sql: string) => (await db.pool.query(sql, [space])).rows;
  return {
    objects: await of("SELECT to_jsonb(o) - '{id,indexed_at,updated_at}'::text[] AS row FROM retrieval_objects o WHERE space_id=$1 ORDER BY object_type, object_id"),
    aliases: await of("SELECT to_jsonb(a) - '{id,retrieval_object_id,created_at}'::text[] AS row FROM retrieval_aliases a WHERE space_id=$1 ORDER BY object_id, alias_kind, normalized_alias"),
    chunks: await of("SELECT object_type, object_id, chunk_index, plain_text, tsv::text, content_hash FROM retrieval_chunks WHERE space_id=$1 ORDER BY object_id, chunk_index"),
    edges: await of("SELECT to_jsonb(e) - '{id,created_at,updated_at}'::text[] AS row FROM retrieval_edges e WHERE space_id=$1 ORDER BY from_object_id, to_object_id, link_type, edge_origin"),
  };
}
async function expectSameAsBuiltFromNothing() {
  const kept = await index();
  await db.pool.query("DELETE FROM retrieval_edges WHERE space_id=$1", [space]);
  await db.pool.query("DELETE FROM retrieval_objects WHERE space_id=$1", [space]);
  await rebuild();
  expect(kept).toEqual(await index());
  return kept;
}
const indexedText = async (id: string) => (await db.pool.query<{ text: string | null }>("SELECT string_agg(plain_text, '' ORDER BY chunk_index) AS text FROM retrieval_chunks WHERE object_id=$1", [id])).rows[0]!.text;
const linksOf = async (id: string) => (await db.pool.query<{ to_object_id: string }>("SELECT to_object_id FROM retrieval_edges WHERE from_object_id=$1 ORDER BY 1", [id])).rows.map(row => row.to_object_id);

const gate = () => { let open!: () => void; const opened = new Promise<void>(resolve => { open = resolve; }); return { open, opened }; };
/** Fails when `work` has not ended after `ms`: what it waited for ends only later. */
const within = <T>(ms: number, work: Promise<T>): Promise<T> => Promise.race([
  work, new Promise<never>((_, reject) => { setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms).unref(); }),
]);
/** Runs `meanwhile` while a rebuild is in the middle of its first batch, which holds the first 50 notes. */
async function duringFirstBatch<T>(meanwhile: () => Promise<T>): Promise<T> {
  const inside = gate(), goOn = gate();
  let held = false;
  adapter.loadCanonical = async (...args) => {
    const object = await loadCanonical.apply(adapter, args);
    if (!held) { held = true; inside.open(); await goOn.opened; }
    return object;
  };
  const rebuilding = rebuild();
  await inside.opened;
  adapter.loadCanonical = loadCanonical;
  try { return await meanwhile(); } finally { goOn.open(); await rebuilding; }
}
/** Which objects are read while `work` runs. */
async function readDuring(work: () => Promise<unknown>): Promise<string[]> {
  const read: string[] = [];
  adapter.loadCanonical = (tx, of, type, id) => { read.push(id); return loadCanonical.call(adapter, tx, of, type, id); };
  try { await work(); return read; } finally { adapter.loadCanonical = loadCanonical; }
}
/** Holds the index row of `id`, as a writer whose transaction goes on does. */
async function holding<T>(id: string, work: (release: () => Promise<void>) => Promise<T>): Promise<T> {
  const client: PoolClient = await db.pool.connect();
  let released = false;
  const release = async () => { if (!released) { released = true; await client.query("COMMIT"); } };
  try {
    await client.query("BEGIN");
    await client.query("SELECT 1 FROM retrieval_objects WHERE object_id=$1 FOR UPDATE", [id]);
    return await work(release);
  } finally { await release(); client.release(); }
}

describe("rebuilding a Space's index beside its writers (real Postgres)", () => {
  it("lets saves, renames, links and new notes through while a batch is being written", async () => {
    const ids = await seedNotes(2 * BATCH + 10), [first, second, third] = ids.slice(-3) as [string, string, string];
    await rebuild();
    const added = await duringFirstBatch(() => within(3_000, (async () => {
      await save(first, { content_json: doc("Saved meanwhile") });
      await save(second, { title: "Renamed meanwhile" });
      await notes().createNoteLink(identity(), first, { target_id: third, target_type: "note" });
      return createNote("Added meanwhile", "Added meanwhile, see [[Renamed meanwhile]]");
    })()));
    expect(await indexedText(first)).toContain("Saved meanwhile");
    expect((await db.pool.query("SELECT title FROM retrieval_objects WHERE object_id=$1", [second])).rows).toEqual([{ title: "Renamed meanwhile" }]);
    expect((await db.pool.query("SELECT 1 FROM note_links WHERE from_object_id=$1 AND to_object_id=$2", [first, third])).rows).toHaveLength(1);
    expect(await linksOf(added)).toEqual([second]);
    await expectSameAsBuiltFromNothing();
  });

  it("does not keep a caller's transaction, and the note it holds, waiting for the rebuild", async () => {
    const ids = await seedNotes(2 * BATCH), id = ids.at(-1)!;
    await rebuild();
    await duringFirstBatch(() => within(3_000, (async () => {
      await withQueryableTransaction(db.pool, async tx => { await save(id, { content_json: doc("In a transaction") }, tx); });
      // Its row is free again for the next person.
      await save(id, { content_json: doc("And the next") });
    })()));
    expect(await indexedText(id)).toContain("And the next");
    await expectSameAsBuiltFromNothing();
  });

  it("leaves connections for everybody else when 20 people save at once", async () => {
    // Twenty saves for the seven connections the rebuild's batch leaves.
    const ids = await seedNotes(2 * BATCH), saved = ids.slice(-20);
    await rebuild();
    await duringFirstBatch(() => within(8_000, (async () => {
      const saves = Promise.all(saved.map((id, i) => save(id, { content_json: doc(`Save ${i} of many`) })));
      await db.pool.query("SELECT 1");
      await saves;
    })()));
    for (const [i, id] of saved.entries()) expect(await indexedText(id)).toContain(`Save ${i} of many`);
    await expectSameAsBuiltFromNothing();
  });

  it("gives way to a writer that holds one of its objects and wants another, and then finishes", async () => {
    const ids = await seedNotes(BATCH), [first, last] = [ids[0]!, ids.at(-1)!];
    await rebuild();
    await setText(first, "First by the writer");
    await setText(last, "Last by the writer");
    // The rebuild locks from the first on and waits for the last, which the writer has; the writer then wants the first.
    const writer = withQueryableTransaction(db.pool, async tx => {
      const index = (id: string) => new RetrievalProjectionService(tx, knowledgeRetrievalRegistry).reindex(space, "note", id);
      await index(last);
      const rebuilding = rebuild();
      await vi.waitFor(async () => expect((await db.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rows).not.toEqual([]), { interval: 5 });
      await index(first);
      return { rebuilding };
    });
    await (await within(5_000, writer)).rebuilding;
    expect(await indexedText(first)).toContain("First by the writer");
    await expectSameAsBuiltFromNothing();
  });

  it("clears what is no longer indexed after looking again, and keeps what came back or was archived and created meanwhile", async () => {
    const ids = await seedNotes(2 * BATCH), [gone, back, leaving] = ids.slice(-3) as [string, string, string];
    await rebuild();
    // Behind the index's back, as a rebuild exists for.
    await db.pool.query("UPDATE notes SET status='archived' WHERE object_id=ANY($1)", [[gone, back]]);
    const added = await duringFirstBatch(async () => {
      await db.pool.query("UPDATE notes SET status='active' WHERE object_id=$1", [back]);
      await db.pool.query("UPDATE notes SET status='archived' WHERE object_id=$1", [leaving]);
      await projection().reindex(space, "note", leaving);
      return createNote("Added", "Added meanwhile");
    });
    expect([await indexedText(gone), await indexedText(leaving)]).toEqual([null, null]);
    expect(await indexedText(back)).toContain("Text");
    expect(await indexedText(added)).toContain("Added meanwhile");
    await expectSameAsBuiltFromNothing();
  });

  it("relates objects once every name is there, without reading them again", async () => {
    const ids = await seedNotes(3 * BATCH);
    // Each links to the next in number, and the numbers go round: some of a batch's targets are always in a later one.
    const read = await readDuring(() => rebuild());
    expect(read.sort()).toEqual(ids);
    expect((await db.pool.query("SELECT count(*)::int AS n FROM retrieval_edges WHERE space_id=$1 AND edge_origin='wikilink'", [space])).rows).toEqual([{ n: ids.length }]);
  });

  it("writes the links a note has now when it is saved between the two stages", async () => {
    const ids = await seedNotes(BATCH + 5), id = ids[0]!;
    let saved = false;
    await rebuild({ onProgress: async ({ stage }) => {
      if (stage !== "edges" || saved) return;
      saved = true;
      await save(id, { content_json: doc("Now [[Note 9]]") });
    } });
    expect(await linksOf(id)).toEqual([ids[8]]);
    await expectSameAsBuiltFromNothing();
  });

  it("goes on where it was interrupted, in either stage, and ends the same", async () => {
    const ids = await seedNotes(3 * BATCH), stale = await createNote("Stale", "Stale");
    await db.pool.query("UPDATE notes SET status='archived' WHERE object_id=$1", [stale]);
    for (const [stage, batches] of [["objects", 2], ["edges", 2]] as const) {
      let at: RebuildProgress | undefined, seen = 0;
      const died = rebuild({ onProgress: async progress => { at = progress; if (progress.stage === stage && progress.after && ++seen === batches) throw new Error("worker died"); } });
      await expect(died).rejects.toThrow("worker died");
      expect(at).toEqual({ stage, after: expect.objectContaining({ objectType: "note" }) });
      const read = await readDuring(() => rebuild({ from: at }));
      // Behind it nothing is written again; without the first attempt's memory the links are read again.
      if (stage === "edges") expect(read.every(id => id > (at!.after as RetrievalObjectRef).objectId)).toBe(true);
      expect(await indexedText(stale)).toBeNull();
      expect((await expectSameAsBuiltFromNothing()).objects).toHaveLength(ids.length);
      await db.pool.query("DELETE FROM retrieval_objects WHERE space_id=$1", [space]);
    }
  });

  it("removes edges that leave an object which is not indexed, except those another object gives", async () => {
    const [from, to, page] = [randomUUID(), randomUUID(), randomUUID()];
    for (const [id, title] of [[from, "From"], [to, "To"], [page, "Page"]] as const) await insertKnowledgeItem(db.pool, { id, spaceId: space, title, content: `${title} text` });
    await db.pool.query(
      `INSERT INTO object_relations (id, space_id, from_object_id, to_object_id, link_type, status, metadata_json, confidence, created_by_user_id, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'supports','active','{}'::jsonb,0.8,$5,now(),now())`, [randomUUID(), space, from, to, owner],
    );
    await db.pool.query("UPDATE knowledge_items SET status='archived' WHERE object_id=$1", [from]);
    const edge = (source: string, target: string, origin: string) => db.pool.query(
      `INSERT INTO retrieval_edges (id,space_id,from_object_type,from_object_id,to_object_type,to_object_id,link_type,edge_origin,edge_status,confidence,evidence_json,created_at,updated_at)
       VALUES ($1,$2,'knowledge_item',$3,'knowledge_item',$4,'related_to',$5,'suggested',0.5,'{}'::jsonb,now(),now())`, [randomUUID(), space, source, target, origin]);
    await edge(from, page, "to_indexed");
    await edge(from, randomUUID(), "to_nothing");
    await edge(page, randomUUID(), "from_indexed");
    await rebuild();
    expect((await db.pool.query("SELECT from_object_id, to_object_id, link_type FROM retrieval_edges WHERE space_id=$1", [space])).rows).toEqual([{ from_object_id: from, to_object_id: to, link_type: "supports" }]);
    await expectSameAsBuiltFromNothing();
  });

  it("refuses to run inside somebody's transaction", async () => {
    await expect(withQueryableTransaction(db.pool, tx => new RetrievalProjectionService(tx, knowledgeRetrievalRegistry).reindexAll(space))).rejects.toThrow("cannot run within a transaction");
  });
});

describe("the rebuild as a Job (real Postgres)", () => {
  const JOB = retrievalReindexJob("knowledge");
  const queue = () => new PgJobQueueRepository(db.pool);
  const request = (userId = owner, domain: "knowledge" | "memory" = "knowledge") => enqueueRetrievalReindex(db.pool, domain, { spaceId: space, userId });
  const job = async (id: string) => (await queue().getJob(id))!;
  const due = () => db.pool.query("UPDATE jobs SET scheduled_at = now() - interval '1 second' WHERE status='pending'");
  const runNext = (types = [JOB]) => {
    const registry = new JobHandlerRegistry(), config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
    registerRetrievalReindexJob(registry, config, "knowledge", knowledgeRetrievalRegistry);
    registerRetrievalReindexJob(registry, config, "memory", memoryRetrievalRegistry);
    return new JobWorker(queue(), registry, randomUUID(), types).processOne();
  };

  it("counts in its result what is indexed, and queues the embedding backfill as whoever asked", async () => {
    await seedNotes(3);
    const id = await request(admin);
    expect(await runNext()).toEqual({ status: "completed", job_id: id });
    const { result_json: result } = await job(id);
    expect(result).toEqual({ reindexed: { note: 3 }, embedding_backfill_job_id: expect.any(String) });
    expect(await job(String(result!.embedding_backfill_job_id))).toMatchObject({ job_type: "retrieval_embedding_backfill", user_id: admin, status: "pending" });
  });

  it("does nothing for somebody who is no longer an owner or admin, also when they lose that meanwhile", async () => {
    const demote = (role: string) => db.pool.query("UPDATE space_memberships SET role=$2 WHERE user_id=$1", [admin, role]);
    await seedNotes(3);
    const id = await request(admin);
    await demote("member");
    expect(await runNext()).toMatchObject({ status: "failed", error: expect.stringContaining("no longer an owner or admin") });
    expect((await index()).objects).toEqual([]);
    // Lost while it runs: the index is rebuilt, and nothing is spent as them.
    await demote("admin");
    let demoted = false;
    adapter.loadCanonical = async (...args) => { if (!demoted) { demoted = true; await demote("member"); } return loadCanonical.apply(adapter, args); };
    expect(await runNext()).toMatchObject({ status: "failed" });
    expect(await job(id)).toMatchObject({ status: "pending", result_json: null });
    expect((await db.pool.query("SELECT 1 FROM jobs WHERE job_type='retrieval_embedding_backfill'")).rows).toEqual([]);
  });

  it("runs one rebuild of an index at a time, reuses one that waits, and never makes another domain wait", async () => {
    await seedNotes(BATCH + 1);
    const first = await request();
    expect(await request()).toBe(first);
    const others = await duringJob(async () => {
      // It may be past what is asked for now.
      const second = await request(), third = await request(admin), memory = await request(owner, "memory");
      expect(new Set([first, second, third, memory]).size).toBe(4);
      expect(await request()).toBe(second);
      expect((await runNext()).status).toBe("deferred");
      expect(await runNext([retrievalReindexJob("memory")])).toEqual({ status: "completed", job_id: memory });
      return [second, third];
    });
    expect((await job(first)).status).toBe("completed");
    // Whichever is taken first, they run in the order they were asked for.
    const completed: unknown[] = [];
    for (let i = 0; i < 6 && completed.length < 2; i += 1) {
      await due();
      const ran = await runNext();
      if (ran.status === "completed") completed.push(ran.job_id); else expect(ran.status).toBe("deferred");
    }
    expect(completed).toEqual(others);
  });

  it("says it is unfinished when others hold it up, and goes on from there", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const ids = await seedNotes(3 * BATCH);
    await rebuild();
    const id = await request();
    await holding(ids[BATCH]!, async release => {
      expect((await runNext()).status).toBe("failed");
      const held = await job(id);
      expect(held).toMatchObject({ status: "pending", attempts: 1, result_json: null, error: expect.stringContaining("not finished") });
      expect(held.payload_json.progress).toEqual({ stage: "objects", after: { objectType: "note", objectId: ids[BATCH - 1] } });
      expect(new Date(held.scheduled_at).getTime()).toBeGreaterThan(Date.now() + 20_000);
      expect((await db.pool.query("SELECT 1 FROM jobs WHERE job_type='retrieval_embedding_backfill'")).rows).toEqual([]);
      await release();
    });
    await due();
    const read = await readDuring(async () => expect((await runNext()).status).toBe("completed"));
    expect(read.slice(0, 2 * BATCH)).toEqual(ids.slice(BATCH));
    await expectSameAsBuiltFromNothing();
  }, 20_000);

  it("stops when another worker has taken the Job over, which goes on with it", async () => {
    const ids = await seedNotes(3 * BATCH), id = await request();
    let batches = 0;
    const read = await readDuring(async () => {
      const load = adapter.loadCanonical;
      adapter.loadCanonical = async (tx, of, type, object) => {
        // Reclaimed as from a dead worker while the second batch is written.
        if (++batches === BATCH + 1) await db.pool.query("UPDATE jobs SET status='pending', claimed_by=NULL WHERE id=$1", [id]);
        return load.call(adapter, tx, of, type, object);
      };
      expect((await runNext()).status).toBe("skipped");
    });
    expect(read).toEqual(ids.slice(0, 2 * BATCH));
    expect(await job(id)).toMatchObject({ status: "pending", attempts: 1, payload_json: { progress: { stage: "objects", after: { objectId: ids[BATCH - 1] } } } });
    expect(await runNext()).toEqual({ status: "completed", job_id: id });
    expect(await job(id)).toMatchObject({ attempts: 2, result_json: { reindexed: { note: ids.length } } });
    await expectSameAsBuiltFromNothing();
  });

  it("keeps progress only for the claim that made it", async () => {
    const id = await request(), claimed = (await queue().claimNext("one", [JOB]))!;
    await queue().startJob(id, "one");
    const as = (worker_id: string, attempts = claimed.attempts) => ({ job_id: id, space_id: space, worker_id, attempts }) as JobEnvelopeForHandler;
    await expect(queue().recordProgress(as("two"), { progress: 1 })).rejects.toThrow("lost its claim");
    await expect(queue().recordProgress(as("one", 7), { progress: 1 })).rejects.toThrow("lost its claim");
    await queue().recordProgress(as("one"), { progress: 2 });
    expect((await job(id)).payload_json).toMatchObject({ space_id: space, progress: 2 });
  });

  /** Runs `meanwhile` while the next Job is in the middle of its first batch. */
  async function duringJob<T>(meanwhile: () => Promise<T>): Promise<T> {
    const inside = gate(), goOn = gate();
    let held = false;
    adapter.loadCanonical = async (...args) => {
      if (!held) { held = true; inside.open(); await goOn.opened; }
      return loadCanonical.apply(adapter, args);
    };
    const running = runNext();
    await inside.opened;
    try { return await meanwhile(); } finally { goOn.open(); expect((await running).status).toBe("completed"); }
  }
});
