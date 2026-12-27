import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { JobWorker } from "../src/modules/jobs/worker.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { knowledgeRetrievalRegistry } from "../src/modules/knowledge/retrievalAdapter.js";
import { memoryRetrievalRegistry } from "../src/modules/memory/retrievalAdapter.js";
import { EMBED_AFTER_EDIT_MAX_OBJECTS, EMBED_AFTER_EDIT_MAX_WAIT_MS, EMBED_AFTER_EDIT_QUIET_MS, embedAfterEdit } from "../src/modules/retrieval/embedding/afterEdit.js";
import { EMBED_CLAIM_TTL_MS, EMBED_DIMENSIONS, RETRIEVAL_EMBEDDING_AFTER_EDIT_JOB, RETRIEVAL_EMBEDDING_JOB } from "../src/modules/retrieval/embedding/config.js";
import { enqueueRetrievalEmbeddingBackfillWithQueue, registerRetrievalEmbeddingHandler, resetAndQueueRetrievalEmbeddingsIn } from "../src/modules/retrieval/embedding/job.js";
import { ProviderEmbedder } from "../src/modules/retrieval/embedding/providerEmbedder.js";
import { RetrievalEmbeddingBackfillService, type RetrievalEmbedder } from "../src/modules/retrieval/embedding/service.js";
import { RetrievalProjectionService } from "../src/modules/retrieval/projectionService.js";
import { RetrievalSearchService } from "../src/modules/retrieval/searchService.js";
import { updateSpaceRetrievalSettings } from "../src/modules/retrieval/settings.js";
import { withQueryableTransaction } from "../src/modules/routeUtils/common.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { insertKnowledgeItem } from "./support/knowledgeFixtures.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

// The derived index is brought to the canonical text in place: chunks whose
// text stays keep their vectors, and only changed text is sent to the paid
// embedding service, once the editing pauses.

const db = useTestDatabase(import.meta.filename, { max: 8 });
const CHUNK = 2200;
let space: string, owner: string, member: string;

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  [space, owner, member] = [randomUUID(), randomUUID(), randomUUID()];
  await seedSpaceOwnerProject(db.pool, { space, owner, project: randomUUID(), spaceType: "team" });
  await seedSpaceMember(db.pool, { space, user: member });
});

const identity = () => ({ spaceId: space, userId: owner });
const notes = () => new PgKnowledgeRepository(db.pool);
const projection = () => new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry);
const doc = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
/** Text of `chars` characters in ten-character words that occur nowhere else in it. */
const words = (chars: number, tag = "w") => Array.from({ length: Math.ceil(chars / 10) }, (_, i) => `${tag}${String(i).padStart(9 - tag.length, "0")}`).join(" ").slice(0, chars);
const replaced = (text: string, at: number, by: string) => text.slice(0, at) + by + text.slice(at + by.length);

/** Its vector tells which text it was made from. */
const vectorOf = (text: string): number[] => {
  const vector = new Array<number>(EMBED_DIMENSIONS).fill(0);
  let hash = 7;
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) % 1_000_003;
  vector[0] = 1000; vector[1] = hash % 997; vector[2] = hash % 991;
  return vector;
};
function embedder(sent: string[] = [], before?: () => Promise<void>): RetrievalEmbedder {
  return { async embed(_space, texts) { sent.push(...texts); await before?.(); return { model: "test-model", vectors: texts.map(vectorOf) }; } };
}
const embed = async (sent: string[] = [], before?: () => Promise<void>) => {
  await new RetrievalEmbeddingBackfillService(db.pool, embedder(sent, before)).backfillSpace(space, { batchLimit: 1000 });
  return sent;
};

async function createNote(text: string, title = "Field notes", extra: Record<string, unknown> = {}): Promise<string> {
  return String((await notes().createNote(identity(), { title, content_json: doc(text), ...extra })).id);
}
const save = (id: string, body: Record<string, unknown>) => notes().updateNote(identity(), id, body);
const saveText = (id: string, text: string) => save(id, { content_json: doc(text) });

interface Chunk { id: string; chunk_index: number; plain_text: string; embedding: string | null }
const chunks = async (objectId: string) => (await db.pool.query<Chunk>(
  "SELECT id, chunk_index, plain_text, embedding::text FROM retrieval_chunks WHERE object_id=$1 ORDER BY chunk_index", [objectId],
)).rows;
const embeddedOf = (rows: Chunk[]) => rows.filter(row => row.embedding !== null);
const expectVectorsOfTheirText = (rows: Chunk[]) => {
  for (const row of embeddedOf(rows)) expect(JSON.parse(row.embedding!).slice(0, 3)).toEqual(vectorOf(row.plain_text).slice(0, 3));
};

/** Every derived row of the Space, without what differs between two equal indexes: ids, times and vectors. */
async function index() {
  const of = async (sql: string) => (await db.pool.query(sql, [space])).rows;
  return {
    objects: await of("SELECT to_jsonb(o) - '{id,indexed_at,updated_at}'::text[] AS row FROM retrieval_objects o WHERE space_id=$1 ORDER BY object_type, object_id"),
    aliases: await of("SELECT to_jsonb(a) - '{id,retrieval_object_id,created_at}'::text[] AS row FROM retrieval_aliases a WHERE space_id=$1 ORDER BY object_id, alias_kind, normalized_alias"),
    chunks: await of(`SELECT object_type, object_id, chunk_index, plain_text, tsv::text, content_hash FROM retrieval_chunks WHERE space_id=$1 ORDER BY object_id, chunk_index`),
    edges: await of("SELECT to_jsonb(e) - '{id,created_at,updated_at}'::text[] AS row FROM retrieval_edges e WHERE space_id=$1 ORDER BY from_object_id, to_object_id, link_type, edge_origin"),
  };
}
/** What the Space's index is when built from nothing. */
async function expectSameAsBuiltFromNothing() {
  const kept = await index();
  expect(kept.chunks.length).toBeGreaterThan(0);
  await db.pool.query("DELETE FROM retrieval_edges WHERE space_id=$1", [space]);
  await db.pool.query("DELETE FROM retrieval_objects WHERE space_id=$1", [space]);
  await projection().reindexAll(space);
  expect(kept).toEqual(await index());
}

async function configureEmbedding(): Promise<void> {
  await db.pool.query(
    `INSERT INTO provider_task_policies (id,space_id,task,chain_json,enabled,created_at,updated_at) VALUES ($1,$2,'retrieval_embedding',$3::jsonb,true,now(),now())`,
    [randomUUID(), space, JSON.stringify([{ provider_id: randomUUID(), model: "test-model" }])],
  );
}
const jobs = async (type = RETRIEVAL_EMBEDDING_AFTER_EDIT_JOB) => (await db.pool.query<{ id: string; status: string; user_id: string; attempts: number; due_in: number; trigger: string; objects: string[] | null }>(
  `SELECT id, status, user_id, attempts, extract(epoch FROM scheduled_at - now())::float8 * 1000 AS due_in, payload_json->>'trigger' AS trigger,
          ARRAY(SELECT o->>'objectId' FROM jsonb_array_elements(payload_json->'objects') o) AS objects
     FROM jobs WHERE job_type=$1 ORDER BY created_at, id`, [type],
)).rows;
/** Runs the waiting embedding Jobs that are due, one after another, and returns the texts sent for each. */
async function runDue(embedding: RetrievalEmbedder["embed"] = embedder().embed): Promise<{ status: string; sent: string[] }[]> {
  const registry = new JobHandlerRegistry(), queue = new PgJobQueueRepository(db.pool), ran: { status: string; sent: string[] }[] = [];
  registerRetrievalEmbeddingHandler(registry, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
  let sent: string[] = [];
  const spy = vi.spyOn(ProviderEmbedder.prototype, "embed").mockImplementation(async (id, texts) => { sent.push(...texts); return embedding(id, texts); });
  try {
    for (;;) {
      sent = [];
      const { status } = await new JobWorker(queue, registry, randomUUID(), [RETRIEVAL_EMBEDDING_JOB, RETRIEVAL_EMBEDDING_AFTER_EDIT_JOB]).processOne();
      if (status === "idle") return ran;
      ran.push({ status, sent });
    }
  } finally { spy.mockRestore(); }
}
const makeDue = () => db.pool.query("UPDATE jobs SET scheduled_at = now() - interval '1 second' WHERE status = 'pending'");

async function refusing<T>(table: string, when: string, work: () => Promise<T>): Promise<T> {
  await db.pool.query(`CREATE FUNCTION test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${when} THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`);
  await db.pool.query(`CREATE TRIGGER test_refuse BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION test_refuse()`);
  try { return await work(); } finally {
    await db.pool.query(`DROP TRIGGER test_refuse ON ${table}`);
    await db.pool.query("DROP FUNCTION test_refuse()");
  }
}

describe("retrieval index kept in place (real Postgres)", () => {
  it.each([
    // [edit, the text afterwards, chunks that keep their vector, of how many]
    ["replaces a word at the start", (text: string) => replaced(text, 0, "changed00"), 5, 6],
    ["replaces a word in the middle", (text: string) => replaced(text, 3 * CHUNK, "changed00"), 5, 6],
    ["inserts in the middle", (text: string) => `${text.slice(0, 3 * CHUNK)} inserted ${text.slice(3 * CHUNK)}`, 3, 6],
    ["adds at the end", (text: string) => `${text} and more`, 5, 6],
    ["cuts the end", (text: string) => text.slice(0, 2 * CHUNK), 2, 3],
    // The chunks are cut at fixed places, so everything after a longer start is other text.
    ["inserts at the start", (text: string) => `inserted ${text}`, 0, 6],
  ] as const)("%s: only chunks whose text changed lose their vector", async (_name, edit, kept, total) => {
    const text = words(5.5 * CHUNK), id = await createNote(text);
    expect(await embed()).toHaveLength(6);
    const before = await chunks(id);
    await saveText(id, edit(text));

    const after = await chunks(id);
    expect(after).toHaveLength(total);
    expect(embeddedOf(after)).toHaveLength(kept);
    expectVectorsOfTheirText(after);
    const known = new Map(before.map(row => [row.id, row.plain_text]));
    for (const row of after) if (known.has(row.id)) expect(row.plain_text).toBe(known.get(row.id));
    // The service is sent what changed and nothing else.
    expect((await embed()).sort()).toEqual(after.filter(row => row.embedding === null).map(row => row.plain_text).sort());
    await expectSameAsBuiltFromNothing();
  });

  it("moves chunks that change places, also where several say the same", async () => {
    // A Knowledge item's text starts with its title, so whole chunks are cut and swapped behind a first one of its own.
    const head = words(CHUNK - "Page ".length - 1, "h"), parts = ["a", "b", "a", "c"].map(tag => words(CHUNK - 1, tag));
    const id = randomUUID();
    const write = async (blocks: string[]) => {
      await db.pool.query("UPDATE knowledge_items SET content='', plain_text=$2 WHERE object_id=$1", [id, [head, ...blocks].map(block => `${block} `).join("")]);
      await db.pool.query("UPDATE space_objects SET summary=NULL WHERE id=$1", [id]);
      await projection().reindex(space, "knowledge_item", id);
    };
    await insertKnowledgeItem(db.pool, { id, spaceId: space, title: "Page", content: "x" });
    await write(parts);
    const texts = (await chunks(id)).map(row => row.plain_text);
    expect(texts.slice(1)).toEqual(parts);
    await embed();
    for (const next of [[parts[1]!, parts[0]!, parts[3]!, parts[2]!], [parts[3]!, parts[0]!], [parts[3]!, parts[0]!, parts[0]!, words(CHUNK - 1, "n")]]) {
      const before = await chunks(id);
      await write(next);
      const after = await chunks(id);
      expect(after.slice(1).map(row => row.plain_text)).toEqual(next);
      expectVectorsOfTheirText(after);
      const available = embeddedOf(before).map(row => row.plain_text);
      const keepable = after.filter(row => { const at = available.indexOf(row.plain_text); return at >= 0 && available.splice(at, 1).length; });
      expect(embeddedOf(after)).toHaveLength(keepable.length);
    }
    await expectSameAsBuiltFromNothing();
  });

  it("keeps the vectors of unchanged text when the whole Space is rebuilt, and drops what is no longer indexed", async () => {
    const [kept, changed, gone] = [await createNote(words(3 * CHUNK), "Kept"), await createNote(words(3 * CHUNK, "x"), "Changed"), await createNote("Archived later", "Gone")];
    await embed();
    const before = await chunks(kept);
    // Behind the index's back, as a rebuild exists for.
    await db.pool.query("UPDATE notes SET plain_text = plain_text || ' more' WHERE object_id=$1", [changed]);
    await db.pool.query("UPDATE notes SET status='archived' WHERE object_id=$1", [gone]);
    expect(await projection().reindexAll(space)).toMatchObject({ note: 2 });
    expect(await chunks(kept)).toEqual(before);
    expect(embeddedOf(await chunks(changed))).toHaveLength((await chunks(changed)).length - 1);
    expect(await chunks(gone)).toEqual([]);
    await expectSameAsBuiltFromNothing();
  });

  it("ends with the newest text when saves and rebuilds of one Space run at once", async () => {
    const text = words(4 * CHUNK), ids = [await createNote(text, "First"), await createNote(text, "Second")];
    await embed();
    await Promise.all([
      ...Array.from({ length: 12 }, (_, i) => saveText(ids[i % 2]!, replaced(text, (i % 4) * CHUNK, `edit${i}`))),
      projection().reindexAll(space), projection().reindexAll(space),
    ]);
    for (const id of ids) {
      const [note] = (await db.pool.query<{ plain_text: string }>("SELECT plain_text FROM notes WHERE object_id=$1", [id])).rows;
      expect((await chunks(id)).map(row => row.plain_text).join(" ").replace(/\s/g, "")).toContain(note!.plain_text.replace(/\s/g, ""));
      expectVectorsOfTheirText(await chunks(id));
    }
    await expectSameAsBuiltFromNothing();
  });

  describe("on two connections at once", () => {
    // One that lost its race would go on asking during the tests after this one.
    let over = false, asking: Promise<unknown>[] = [];
    afterEach(async () => { over = true; await Promise.allSettled(asking); over = false; asking = []; });
    const somebodyWaits = () => {
      const asked = vi.waitFor(async () => {
        if (!over) expect((await db.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rows).not.toEqual([]);
      }, { timeout: 5_000, interval: 10 });
      asking.push(asked);
      return asked;
    };
    /** Both arrive, or the one who does goes on once the other waits for something it holds. */
    function meeting(): () => Promise<unknown> {
      let arrived = 0, go!: () => void;
      const both = new Promise<void>(resolve => { go = resolve; });
      return () => { if (++arrived === 2) go(); return Promise.race([both, somebodyWaits()]); };
    }

    it("two changes that touch the same objects in another order both index them", async () => {
      const [a, b] = [await createNote("One"), await createNote("Two")];
      const link = (from: string, to: string) => withQueryableTransaction(db.pool, tx => new PgKnowledgeRepository(tx).createNoteLink(identity(), from, { target_id: to, target_type: "note" }));
      // Both have read their first note, and hold it, before either goes on.
      const meet = meeting(), adapter = knowledgeRetrievalRegistry.adapterFor("note")!, load = adapter.loadCanonical, failures: string[] = [];
      const loaded = new WeakSet<object>();
      adapter.loadCanonical = async (tx, ...args) => {
        const object = await load.call(adapter, tx, ...args);
        if (!loaded.has(tx)) { loaded.add(tx); await meet(); }
        return object;
      };
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(text => { failures.push(String(text)); return true; });
      try { await Promise.all([link(a, b), link(b, a)]); } finally { adapter.loadCanonical = load; stderr.mockRestore(); }
      expect(failures).toEqual([]);
      await expectSameAsBuiltFromNothing();
    });

    it("a change in several steps and a rebuild both succeed, and the rebuild keeps what was added meanwhile", async () => {
      const [a, b] = [await createNote("One"), await createNote("Two")].sort() as [string, string];
      for (const [held, wanted] of [[a, b], [b, a]] as const) {
        const adapter = knowledgeRetrievalRegistry.adapterFor("note")!, load = adapter.loadCanonical, meet = meeting();
        let changing: object | undefined, met = false;
        adapter.loadCanonical = async (tx, ...args) => {
          const object = await load.call(adapter, tx, ...args);
          if (tx !== changing && !met) { met = true; await meet(); }
          return object;
        };
        const steps = withQueryableTransaction(db.pool, async tx => {
          changing = tx;
          const index = (id: string) => new RetrievalProjectionService(tx, knowledgeRetrievalRegistry).reindex(space, "note", id);
          await index(held); await meet(); await index(wanted);
        });
        const rebuild = projection().reindexAll(space);
        try { expect((await Promise.allSettled([steps, rebuild])).map(result => result.status)).toEqual(["fulfilled", "fulfilled"]); } finally { adapter.loadCanonical = load; }
      }
      // A note created while the rebuild runs, after it has listed the notes.
      const list = knowledgeRetrievalRegistry.adapterFor("note")!, original = list.listObjectIds;
      let creating: Promise<string> | undefined;
      list.listObjectIds = async (...args) => {
        const listed = await original.apply(list, args);
        creating = createNote("Added [[One]]", "Added");
        // It is there, and either indexed already or waits to be.
        await vi.waitFor(async () => expect((await db.pool.query("SELECT 1 FROM space_objects WHERE title='Added'")).rows).toHaveLength(1), { interval: 10 });
        await Promise.race([creating, somebodyWaits()]);
        return listed;
      };
      try { await projection().reindexAll(space); } finally { list.listObjectIds = original; }
      expect((await chunks(await creating!)).map(row => row.plain_text).join()).toContain("Added");
      await expectSameAsBuiltFromNothing();
    });
  });

  it("saves the note and leaves its index whole when a chunk cannot be written", async () => {
    const text = words(4 * CHUNK), id = await createNote(text);
    await embed();
    const before = [await index(), await chunks(id)];
    await refusing("retrieval_chunks", "NEW.plain_text LIKE '%refused%'", () => saveText(id, `${text} refused`));
    expect(String((await notes().getNote(identity(), id))!.plain_text)).toMatch(/refused$/);
    expect([await index(), await chunks(id)]).toEqual(before);
    // The next save repairs it.
    await saveText(id, `${text} written`);
    await expectSameAsBuiltFromNothing();
  });

  it("never stores a vector computed for text that was replaced meanwhile", async () => {
    const text = words(3 * CHUNK), id = await createNote(text);
    const sent = await embed([], async () => { await saveText(id, replaced(text, 0, "changed00")); });
    expect(sent).toHaveLength(4);
    const after = await chunks(id);
    expect(after.filter(row => row.embedding === null).map(row => row.chunk_index)).toEqual([0]);
    expectVectorsOfTheirText(after);
  });

  it("recomputes every vector when the Space changes its embedding model", async () => {
    const id = await createNote(words(3 * CHUNK));
    await embed();
    const sent: string[] = [];
    const other: RetrievalEmbedder = { async embed(_space, texts) { sent.push(...texts); return { model: "other-model", vectors: texts.map(vectorOf) }; } };
    await saveText(id, `${words(3 * CHUNK)} more`);
    await resetAndQueueRetrievalEmbeddingsIn(db.pool, { spaceId: space, userId: owner, trigger: "test" });
    await new RetrievalEmbeddingBackfillService(db.pool, other).backfillSpace(space, { batchLimit: 1000 });
    expect(new Set(sent)).toEqual(new Set((await chunks(id)).map(row => row.plain_text)));
    expect((await db.pool.query("SELECT DISTINCT embedding_model FROM retrieval_chunks WHERE object_id=$1", [id])).rows).toEqual([{ embedding_model: "other-model" }]);
  });

  it("stops finding a note for whoever lost it, before and after the index hears of it", async () => {
    const id = await createNote(words(2 * CHUNK), "Shared plan", { visibility: "space_shared" });
    await embed();
    const [first] = await chunks(id);
    const search = async (viewerUserId: string) => (await new RetrievalSearchService(db.pool, knowledgeRetrievalRegistry, { queryEmbedder: { async embedQuery() { return vectorOf(first!.plain_text); } } })
      .search({ spaceId: space, viewerUserId, objectTypes: ["note"], query: "qqq zzz nothing alike", maxResults: 5 })).items.map(item => item.object_id);
    expect(await search(member)).toEqual([id]);
    await db.pool.query("UPDATE space_objects SET visibility='private' WHERE id=$1", [id]);
    expect(await search(member)).toEqual([]);
    await projection().reindex(space, "note", id);
    expect((await db.pool.query("SELECT visibility FROM retrieval_objects WHERE object_id=$1", [id])).rows).toEqual([{ visibility: "private" }]);
    expect(await search(member)).toEqual([]);
    expect(await search(owner)).toEqual([id]);
    // Its text is the same, so its vectors are.
    expect(embeddedOf(await chunks(id))).toHaveLength((await chunks(id)).length);
  });

  it("sends as many statements for a long note as for a short one", async () => {
    const statements = async (work: () => Promise<unknown>) => {
      const target = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown }, original = target.query;
      let count = 0;
      target.query = function (this: unknown, ...args: unknown[]) { count += 1; return original.apply(this, args); };
      try { await work(); return count; } finally { target.query = original; }
    };
    const [short, long] = [words(2 * CHUNK), words(30 * CHUNK)];
    const [shortId, longId] = [await createNote(short), await createNote(long)];
    await embed();
    // At the start: every chunk is written anew.
    const few = await statements(() => projectText(shortId, `inserted ${short}`)), many = await statements(() => projectText(longId, `inserted ${long}`));
    expect(many).toBe(few);
    expect(many).toBeLessThan(20);
  });
  const projectText = async (id: string, text: string) => {
    await db.pool.query("UPDATE notes SET plain_text=$2 WHERE object_id=$1", [id, text]);
    await projection().reindex(space, "note", id);
  };
});

describe("embedding what an edit changed (real Postgres)", () => {
  it("queues one Job for many saves, due a minute after the last", async () => {
    await configureEmbedding();
    const text = words(4 * CHUNK), id = await createNote(text);
    for (let i = 0; i < 6; i += 1) await saveText(id, `${text} save ${i}`);
    const [job, ...others] = await jobs();
    expect(others).toEqual([]);
    expect(job).toMatchObject({ status: "pending", user_id: owner, trigger: "note_edit", objects: [id] });
    // Part of the pause has passed when the next save comes: it counts from there again.
    await db.pool.query("UPDATE jobs SET scheduled_at = now() + interval '50 seconds'");
    await saveText(id, `${text} later`);
    const [moved, ...more] = await jobs();
    expect(more).toEqual([]);
    expect(moved!.id).toBe(job!.id);
    expect(moved!.due_in).toBeGreaterThan(EMBED_AFTER_EDIT_QUIET_MS * 0.9);
    expect(moved!.due_in).toBeLessThanOrEqual(EMBED_AFTER_EDIT_QUIET_MS);
  });

  it("waits ten minutes at most for somebody who never pauses", async () => {
    await configureEmbedding();
    const id = await createNote("First text");
    const saveAfter = async (minutes: number) => {
      await db.pool.query("UPDATE jobs SET created_at = now() - make_interval(secs => $1)", [minutes * 60]);
      await saveText(id, `Text after ${minutes} minutes`);
      const [job, ...others] = await jobs();
      expect(others).toEqual([]);
      return job!.due_in;
    };
    expect(await saveAfter(8)).toBeGreaterThan(EMBED_AFTER_EDIT_QUIET_MS * 0.9);
    const late = await saveAfter(9.5);
    expect(late).toBeLessThanOrEqual(EMBED_AFTER_EDIT_MAX_WAIT_MS - 9.5 * 60_000);
    expect(late).toBeGreaterThan(10_000);
    expect(await saveAfter(11)).toBeLessThanOrEqual(0);
    expect(await runDue()).toEqual([{ status: "completed", sent: [expect.stringContaining("Text after 11 minutes")] }]);
  });

  it("embeds every object edited meanwhile, and leaves what the Space lacked before", async () => {
    const [gap, first, second] = [await createNote(words(3 * CHUNK, "g"), "Gap"), await createNote(words(3 * CHUNK, "a"), "First"), await createNote(words(3 * CHUNK, "b"), "Second")];
    await new RetrievalEmbeddingBackfillService(db.pool, embedder()).backfillSpace(space, { objects: [first, second].map(objectId => ({ objectType: "note", objectId })) });
    expect(embeddedOf(await chunks(gap))).toEqual([]);
    await configureEmbedding();
    await saveText(first, replaced(words(3 * CHUNK, "a"), CHUNK, "changed00"));
    await saveText(second, `${words(3 * CHUNK, "b")} more`);
    expect((await jobs()).map(job => job.objects!.sort())).toEqual([[first, second].sort()]);
    const changed = [...await chunks(first), ...await chunks(second)].filter(row => row.embedding === null).map(row => row.plain_text);
    expect(changed.length).toBeGreaterThanOrEqual(2);
    await makeDue();
    const [ran, ...others] = await runDue();
    expect(others).toEqual([]);
    expect(ran!.sent.sort()).toEqual(changed.sort());
    expect(embeddedOf(await chunks(gap))).toEqual([]);
    for (const id of [first, second]) { expect(embeddedOf(await chunks(id))).toHaveLength((await chunks(id)).length); expectVectorsOfTheirText(await chunks(id)); }
    // An explicit backfill is what fills the gap.
    await enqueueRetrievalEmbeddingBackfillWithQueue(new PgJobQueueRepository(db.pool), { spaceId: space, userId: owner, trigger: "settings" });
    expect((await runDue())[0]!.sent.sort()).toEqual((await chunks(gap)).map(row => row.plain_text).sort());
  });

  it("misses no edit made while a Job runs", async () => {
    await configureEmbedding();
    const id = await createNote("First text"), other = await createNote("Other text");
    await makeDue();
    const [first, ...others] = await runDue(async (_space, texts) => {
      if (texts.some(text => text.includes("First text"))) {
        await saveText(id, "Second text");
        await saveText(other, "Another text");
      }
      return { model: "test-model", vectors: texts.map(vectorOf) };
    });
    expect([first!.status, others]).toEqual(["completed", []]);
    expect((await jobs()).map(job => [job.status, job.objects!.sort()])).toEqual([["completed", [id, other].sort()], ["pending", [id, other].sort()]]);
    await makeDue();
    expect((await runDue())[0]!.sent.sort()).toEqual([expect.stringContaining("Second text"), expect.stringContaining("Another text")]);
    for (const note of [id, other]) expectVectorsOfTheirText(await chunks(note));
    expect((await db.pool.query("SELECT 1 FROM retrieval_chunks WHERE embedding IS NULL")).rows).toEqual([]);
  });

  it("is never taken for a backfill of the Space, nor that for it", async () => {
    await configureEmbedding();
    const queue = new PgJobQueueRepository(db.pool), id = await createNote("First text");
    const explicit = () => enqueueRetrievalEmbeddingBackfillWithQueue(queue, { spaceId: space, userId: owner, trigger: "settings" });
    const { jobId, deduped } = await explicit();
    expect(deduped).toBeUndefined();
    // Due now, whatever edits do, and the edit's own keeps waiting.
    await saveText(id, "Second text");
    expect(await explicit()).toEqual({ jobId, deduped: true });
    expect(await jobs(RETRIEVAL_EMBEDDING_JOB)).toEqual([expect.objectContaining({ id: jobId, status: "pending", trigger: "settings" })]);
    expect((await jobs(RETRIEVAL_EMBEDDING_JOB))[0]!.due_in).toBeLessThanOrEqual(0);
    const [edit, ...others] = await jobs();
    expect(others).toEqual([]);
    expect(edit!.due_in).toBeGreaterThan(EMBED_AFTER_EDIT_QUIET_MS * 0.9);
    // Whichever comes second finds the text embedded and sends nothing.
    expect((await runDue()).map(run => run.sent.length)).toEqual([1]);
    await makeDue();
    expect(await runDue()).toEqual([{ status: "completed", sent: [] }]);
  });

  it("puts what one Job has no room for into another, never into a backfill of the Space", async () => {
    await configureEmbedding();
    const edited = (from: number, count: number) => embedAfterEdit(db.pool, space, owner, "test", Array.from({ length: count }, (_, i) => (
      { ref: { objectType: "note" as const, objectId: `note-${from + i}` }, ownerUserId: owner, unembedded: 1 })));
    await edited(0, EMBED_AFTER_EDIT_MAX_OBJECTS - 1);
    await edited(1000, 3);
    expect((await jobs()).map(job => job.objects!.length)).toEqual([EMBED_AFTER_EDIT_MAX_OBJECTS, 2]);
    // One command that changed many objects.
    await edited(5000, 2 * EMBED_AFTER_EDIT_MAX_OBJECTS);
    const all = (await jobs()).flatMap(job => job.objects!);
    expect(all).toHaveLength(new Set(all).size);
    expect(all).toHaveLength(3 * EMBED_AFTER_EDIT_MAX_OBJECTS + 2);
    expect(Math.max(...(await jobs()).map(job => job.objects!.length))).toBe(EMBED_AFTER_EDIT_MAX_OBJECTS);
    expect(await jobs(RETRIEVAL_EMBEDDING_JOB)).toEqual([]);
  });

  it("keeps a Job from starting before the edit it was given is committed, and makes no other edit wait", async () => {
    await configureEmbedding();
    const [id, other] = [await createNote("First text"), await createNote("Other text")];
    await makeDue();
    const queue = new PgJobQueueRepository(db.pool);
    await withQueryableTransaction(db.pool, async tx => {
      await new PgKnowledgeRepository(tx).updateNote(identity(), id, { content_json: doc("Second text") });
      await tx.query("UPDATE jobs SET scheduled_at = now() - interval '1 second'");
      expect(await queue.claimNext("worker", [RETRIEVAL_EMBEDDING_AFTER_EDIT_JOB])).toBeNull();
      await saveText(other, "Another text");
    });
    expect((await jobs()).map(job => job.objects!.sort())).toEqual([[id, other].sort(), [other]]);
    expect((await runDue())[0]!.sent.sort()).toEqual([expect.stringContaining("Second text"), expect.stringContaining("Another text")]);
  });

  it("tries again after a while when the service fails, for the same objects", async () => {
    await configureEmbedding();
    const id = await createNote("First text"), down = async () => { throw new Error("service down"); };
    await makeDue();
    expect((await runDue(down)).map(run => run.status)).toEqual(["failed"]);
    const [failed] = await jobs();
    expect(failed).toMatchObject({ status: "pending", attempts: 1, objects: [id] });
    expect(failed!.due_in).toBeGreaterThan(5 * 60_000);
    // An edit meanwhile does not bring the failing one forward.
    await saveText(id, "Second text");
    expect((await jobs()).map(job => job.attempts)).toEqual([1, 0]);
    expect((await jobs())[0]!.due_in).toBeGreaterThan(5 * 60_000);
    await makeDue();
    expect((await runDue()).flatMap(run => run.sent)).toEqual([expect.stringContaining("Second text")]);
  });

  it("comes back for chunks that a worker which died still holds", async () => {
    await configureEmbedding();
    const id = await createNote("First text");
    await db.pool.query("UPDATE retrieval_chunks SET embedding_claim_id = 'dead', embedding_claimed_at = now() - interval '10 minutes'");
    await makeDue();
    expect(await runDue()).toEqual([{ status: "deferred", sent: [] }]);
    const [job] = await jobs();
    expect(job).toMatchObject({ status: "pending", attempts: 0, objects: [id] });
    expect(job!.due_in).toBeGreaterThan(EMBED_CLAIM_TTL_MS - 11 * 60_000);
    expect(job!.due_in).toBeLessThan(EMBED_CLAIM_TTL_MS - 9 * 60_000);
    await db.pool.query("UPDATE retrieval_chunks SET embedding_claimed_at = now() - interval '16 minutes'");
    await makeDue();
    expect(await runDue()).toEqual([{ status: "completed", sent: [expect.stringContaining("First text")] }]);
  });

  it("takes a dead worker's chunks a few at a time, and goes on until none is left", async () => {
    await configureEmbedding();
    await createNote(Array.from({ length: 1500 }, (_, index) => `word${index}`).join(" "));
    const { rows: [{ n }] } = await db.pool.query("UPDATE jobs SET payload_json = jsonb_set(payload_json::jsonb, '{batch_limit}', '4') RETURNING (SELECT count(*)::int FROM retrieval_chunks WHERE embedding IS NULL) AS n");
    expect(n).toBeGreaterThan(1);
    await db.pool.query("UPDATE retrieval_chunks SET embedding_claim_id = 'dead', embedding_claimed_at = now() - interval '16 minutes'");
    const runs = [];
    for (let i = 0; i < n + 2; i += 1) { await makeDue(); runs.push(...await runDue()); if (runs.at(-1)?.status === "completed") break; }
    expect(runs.map(run => run.sent.length)).toEqual(new Array(n).fill(1));
    expect(runs.map(run => run.status)).toEqual([...new Array(n - 1).fill("deferred"), "completed"]);
  });

  it("embeds nothing for a Job that names no objects", async () => {
    const id = await createNote("Some text");
    await new PgJobQueueRepository(db.pool).enqueue({ job_type: RETRIEVAL_EMBEDDING_AFTER_EDIT_JOB, space_id: space, user_id: owner, max_attempts: 1, payload: { space_id: space } });
    expect(await runDue()).toEqual([{ status: "failed", sent: [] }]);
    expect(embeddedOf(await chunks(id))).toEqual([]);
  });

  it("queues nothing without an embedding service, with egress off, or when no text changed", async () => {
    const id = await createNote("Some text");
    await saveText(id, "Other text");
    expect(await jobs()).toEqual([]);
    await configureEmbedding();
    await updateSpaceRetrievalSettings(db.pool, space, { external_egress_enabled: false });
    await saveText(id, "Third text");
    expect(await jobs()).toEqual([]);
    await updateSpaceRetrievalSettings(db.pool, space, { external_egress_enabled: true });
    await db.pool.query("DELETE FROM jobs");
    await embed();
    await saveText(id, "Third text");
    await projection().reindexAll(space);
    expect(await jobs()).toEqual([]);
    await save(id, { title: "Another title" });
    expect(await jobs()).toHaveLength(1);
  });

  it("indexes the text by its words even when the backfill cannot be queued", async () => {
    await configureEmbedding();
    const id = await createNote("Before");
    await db.pool.query("DELETE FROM jobs");
    await refusing("jobs", "true", () => withQueryableTransaction(db.pool, tx => new PgKnowledgeRepository(tx).updateNote(identity(), id, { content_json: doc("After the edit") })));
    expect((await chunks(id)).map(row => row.plain_text).join()).toContain("After the edit");
    expect(await jobs()).toEqual([]);
  });
});

describe("retrieval edges (real Postgres)", () => {
  const edges = async () => (await db.pool.query(
    "SELECT from_object_id, to_object_type, to_object_id, link_type, edge_origin, edge_status FROM retrieval_edges WHERE space_id=$1 ORDER BY edge_origin, from_object_id", [space],
  )).rows;
  const item = async (title: string, content: string) => {
    const id = randomUUID();
    await insertKnowledgeItem(db.pool, { id, spaceId: space, title, content, slug: title.toLowerCase() });
    return id;
  };
  const relate = (from: string, to: string) => db.pool.query(
    `INSERT INTO object_relations (id, space_id, from_object_id, to_object_id, link_type, status, metadata_json, confidence, created_by_user_id, created_at, updated_at)
     VALUES ($1,$2,$3,$4,'supports','active','{}'::jsonb,0.8,$5,now(),now())`, [randomUUID(), space, from, to, owner],
  );

  it("follow the links in the text and the recorded relations, and write nothing canonical", async () => {
    const beta = await item("Beta", "Beta target content."), page = await item("Alpha", "Alpha links to [[Beta]] and [the page](https://example.test/source).");
    const source = String((await notes().createSource(identity(), { title: "A source", source_type: "webpage", visibility: "space_shared", uri: "https://example.test/source", raw_text: "Source text" })).id);
    await db.pool.query("UPDATE sources SET status='processed' WHERE object_id=$1", [source]);
    await relate(page, beta);
    const canonical = async () => (await db.pool.query("SELECT 'item' AS kind, object_id AS id, xmin::text FROM knowledge_items UNION ALL SELECT 'relation', id, xmin::text FROM object_relations UNION ALL SELECT 'object', id, xmin::text FROM space_objects ORDER BY 1, 2")).rows;
    const before = await canonical();
    await projection().reindexAll(space);
    const found = await edges();
    expect(found).toEqual(expect.arrayContaining([
      { from_object_id: page, to_object_type: "knowledge_item", to_object_id: beta, link_type: "related_to", edge_origin: "wikilink", edge_status: "suggested" },
      { from_object_id: page, to_object_type: "source", to_object_id: source, link_type: "related_to", edge_origin: "markdown_link", edge_status: "suggested" },
      { from_object_id: page, to_object_type: "knowledge_item", to_object_id: beta, link_type: "supports", edge_origin: "object_relation_projection", edge_status: "derived" },
    ]));
    // Indexing the target again leaves what points at it.
    await projection().reindex(space, "knowledge_item", beta);
    expect(await edges()).toEqual(found);
    expect(await canonical()).toEqual(before);
    // A link and a relation that are gone take their edges along, and only theirs.
    await db.pool.query("UPDATE knowledge_items SET content='No link', plain_text='No link' WHERE object_id=$1", [page]);
    await db.pool.query("DELETE FROM object_relations WHERE from_object_id=$1", [page]);
    await db.pool.query("UPDATE space_objects SET summary=NULL WHERE id=$1", [page]);
    await projection().reindex(space, "knowledge_item", page);
    expect(await edges()).toEqual([]);
  });

  it("a rebuild clears stale edges of its own types only", async () => {
    const id = await item("Alpha", "Alpha text");
    for (const [type, origin] of [["knowledge_item", "stale"], ["memory_entry", "other_registry"]]) {
      await db.pool.query(
        `INSERT INTO retrieval_edges (id,space_id,from_object_type,from_object_id,to_object_type,to_object_id,link_type,edge_origin,edge_status,confidence,evidence_json,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$3,'elsewhere','related_to',$5,'suggested',0.5,'{}'::jsonb,now(),now())`, [randomUUID(), space, type, id, origin],
      );
    }
    await projection().reindexAll(space);
    expect((await edges()).map(edge => edge.edge_origin)).toEqual(["other_registry"]);
  });

  it("indexes a Memory without writing to it", async () => {
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO memory_entries (id, space_id, scope_type, memory_type, status, visibility, sensitivity_level, confidence, importance, version, access_count, title, content, owner_user_id, created_at, updated_at)
       VALUES ($1,$2,'user','fact','active','space_shared','normal',1,0.5,1,0,'Coffee','Prefers oat milk.',$3,now(),now())`, [id, space, owner],
    );
    const row = async () => (await db.pool.query("SELECT xmin::text, memory_entries.* FROM memory_entries")).rows;
    const before = await row();
    expect(await new RetrievalProjectionService(db.pool, memoryRetrievalRegistry).reindex(space, "memory_entry", id)).toMatchObject({ unembedded: 1 });
    expect(await row()).toEqual(before);
    expect((await index()).aliases).toHaveLength(1);
    // Who may read it is always one of the kinds the index knows: the table takes no other.
    for (const [column, constraint] of [["visibility", "ck_memory_entries_visibility"], ["access_level", "ck_memory_entries_access_level"]] as const) {
      await expect(db.pool.query(`UPDATE memory_entries SET ${column}='unknown' WHERE id=$1`, [id])).rejects.toMatchObject({ code: "23514", constraint });
    }
    // One that must not be indexed leaves nothing behind.
    await db.pool.query("UPDATE memory_entries SET status='archived' WHERE id=$1", [id]);
    expect(await new RetrievalProjectionService(db.pool, memoryRetrievalRegistry).reindex(space, "memory_entry", id)).toBeNull();
    expect((await index()).objects).toEqual([]);
  });
});
