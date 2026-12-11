import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedConversationMessages, seedProjectMainlineRoom, seedRun, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { loadConfig, type ServerConfig } from "../src/config.js";
import {
  conversationInheritance, conversationSourceFacts, hasProjectBoundRead, hasSensitivePluginRead, inheritedReads, persistRunContextTaint, readRunContextTaint, runSensitiveReads,
  ORDINARY_SOURCE_OWNERS_VERSION, sensitiveConversationReads, SOURCE_FACTS_VERSION, UNRESOLVED_SENSITIVE_READ,
} from "../src/modules/runs/contextTaint.js";

const UNRESOLVED_PLUGIN_READ = { plugin_id: UNRESOLVED_SENSITIVE_READ.pluginId, data_class: "sensitive", owner_user_id: null };
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { sensitiveTaintEgressContext } from "../src/modules/plugins/egress.js";
import { PgSessionRepository } from "../src/modules/sessions/repository.js";
import { RoomService } from "../src/modules/rooms/service.js";
import { purgeExpiredRoomConversations } from "../src/modules/rooms/conversationTrash.js";
import { waitForBlockedBy } from "./support/lockWait.js";

// Which private-source reads a conversation holds (ADR 0030/0033 §6), on real PostgreSQL with synthetic
// Runs and messages only: no mailbox, Host or model. Owners stay the real data owners, every Run and
// message of a long conversation counts, old references are checked against their source, and an
// answer that cannot be complete says so (and a reference out of it is refused).
const db = useTestDatabase(import.meta.filename);
let config: ServerConfig;
let space: string, spaceOwner: string, owner: string, peer: string, project: string, room: string, agent: string, version: string;

const taint = (reads: unknown[]) => JSON.stringify({ schema_version: 1, narrowest_visibility: "private", input_owner_user_ids: [], non_instructing_owner_user_ids: [], personal_memory_grant_ids: [], plugin_reads: reads });

beforeEach(async () => {
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  space = randomUUID(); spaceOwner = randomUUID(); owner = randomUUID(); peer = randomUUID(); project = randomUUID();
  agent = randomUUID(); version = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner: spaceOwner, project, spaceType: "team" });
  for (const user of [owner, peer]) {
    await seedSpaceMember(db.pool, { space, user });
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, user]);
  }
  room = (await db.pool.query<{ id: string }>(`SELECT id FROM rooms WHERE project_id=$1 AND is_mainline`, [project])).rows[0]?.id
    ?? (await seedProjectMainlineRoom(db.pool, { space, project, owner: spaceOwner })).roomId;
  for (const user of [owner, peer]) await db.pool.query(`INSERT INTO room_user_members(id,space_id,room_id,user_id,role,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,'member','active',now(),now()) ON CONFLICT DO NOTHING`, [randomUUID(), space, room, user]);
  await seedRun(db.pool, { id: randomUUID(), space, owner: spaceOwner, agent, version });
  config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: mkdtempSync(join(tmpdir(), "rainver-sensitive-reads-")) });
});

async function conversation(): Promise<string> {
  return (await new PgSessionRepository(db.pool).createRoomConversation({ space_id: space, room_id: room, project_id: project, project_folder_id: null, title: "Mail", metadata: {} })).id;
}

/** A finished Run of the conversation instructed by `by`, with these taint reads; `logOwner` adds its own read log. */
async function run(session: string, by: string, reads: unknown[], logOwner?: string): Promise<string> {
  const id = randomUUID();
  await seedRun(db.pool, { id, space, owner: by, agent, version, existingAgent: true });
  await db.pool.query(`UPDATE runs SET session_id=$2,instructed_by_user_id=$3,visibility='private',has_context_taint=true,context_taint_json=$4::jsonb WHERE id=$1`, [id, session, by, taint(reads)]);
  if (logOwner) await db.pool.query(`INSERT INTO agent_data_read_logs (id,space_id,owner_user_id,run_id,agent_id,action_id,resource_type,resource_ids_json,data_class,grant_id,accessed_at)
    VALUES ($1,$2,$3,$4,$5,'source.gmail.mail.read','gmail_message','[]'::jsonb,'sensitive',NULL,now())`, [randomUUID(), space, logOwner, id, agent]);
  return id;
}

/**
 * A reference message whose provenance names `sourceId`. `reads` undefined writes one from before reads were
 * recorded; `version` 2 marks a list written with real owners (the current writer), without it an old list.
 */
function referenceMessage(sourceId: string, reads?: unknown, version?: unknown) {
  return {
    id: randomUUID(), role: "system", content: "quoted", userId: owner,
    metadata: { room_display: "reference", reference: {
      kind: "messages", source_id: sourceId, source_room_id: room, source_title: "Mail", item_ids: [], trust: "domain_approved", clipped: false,
      attached_by_user_id: owner, attached_at: new Date().toISOString(), ...(reads === undefined ? {} : { sensitive_reads: reads }),
      ...(version === undefined ? {} : { sensitive_reads_version: version }),
    } },
  };
}

/** Shared Gmail text; `version` 2 marks reads recorded with real owners. */
function sharedMessage(sender: string, reads?: unknown, version?: unknown) {
  return { id: randomUUID(), role: "user", content: "Shared excerpt.", userId: sender, metadata: {
    shared_from: "private_gmail_summary", ...(reads === undefined ? {} : { sensitive_reads: reads }), ...(version === undefined ? {} : { sensitive_reads_version: version }),
  } };
}

const gmail = (ownerUserId: string | null) => ({ pluginId: "core:gmail", ownerUserId });
const sorted = (reads: { pluginId: string; ownerUserId: string | null }[]) => [...reads].sort((a, b) => `${a.pluginId}${a.ownerUserId}`.localeCompare(`${b.pluginId}${b.ownerUserId}`));

/** The owner's older turn: an unmarked empty source-owner list, which only the attachment history can answer. */
async function legacyTurn(session: string): Promise<string> {
  const id = await run(session, owner, []);
  await db.pool.query(`UPDATE runs SET context_taint_json=$2::jsonb WHERE id=$1`, [id, JSON.stringify({ schema_version: 1, narrowest_visibility: "private",
    input_owner_user_ids: [owner], non_instructing_owner_user_ids: [], ordinary_owner_user_ids: [], personal_memory_grant_ids: [], ordinary_source_owner_user_ids: [] })]);
  return id;
}

async function say(session: string): Promise<string> {
  return (await seedConversationMessages(db.pool, { space, session, messages: [{ id: randomUUID(), role: "user", content: "See this.", userId: owner }] }))[0]!;
}

/** The owner's image went out with their turn in `session`: the attachment history that answers `legacyTurn`. */
async function ownerImage(session: string): Promise<void> {
  const said = await say(session), media = randomUUID(), sha = "b".repeat(64);
  await db.pool.query(`INSERT INTO conversation_input_media (id,space_id,owner_user_id,filename,media_type,byte_size,sha256,storage_path,lifecycle,message_id,expires_at,claimed_at,created_at)
    VALUES ($1,$2,$3,'photo.png','image/png',1,$4,'media/photo.png','claimed',$5,now()+interval '1 day',now(),now())`, [media, space, owner, sha, said]);
  await db.pool.query(`INSERT INTO message_input_parts (id,space_id,session_id,message_id,position,kind,media_id,display_name,media_type,byte_size,sha256)
    VALUES ($1,$2,$3,$4,0,'image',$5,'photo.png','image/png',1,$6)`, [randomUUID(), space, session, said, media, sha]);
}

/** Moves a conversation to the recycle bin `age` ago (past the 30-day window: due for the purge). */
async function trash(session: string, age: string): Promise<void> {
  await db.pool.query(`UPDATE sessions SET status='deleted', deleted_at=now() - $2::interval, deleted_from_status='active' WHERE id=$1`, [session, age]);
}

/**
 * Work paused on connections of its own is unwound after each test, so a failed assertion never leaves a paused read
 * or purge, an open transaction, or work beside them behind: every pause is lifted first; then each connection's
 * holder waits for the work it started there before it ends its transaction and returns the connection; and last,
 * the work started beside them on the pool is awaited.
 */
const resumes: (() => void)[] = [];
const unwind: (() => Promise<void>)[] = [];
const beside: Promise<unknown>[] = [];
afterEach(async () => {
  for (const resume of resumes.splice(0)) resume();
  for (const step of unwind.splice(0).reverse()) await step();
  await Promise.allSettled(beside.splice(0));
});

/**
 * A connection of its own for paused work, with its backend pid. A connection borrowed but not set up (the pid read
 * failed) is destroyed rather than returned, and the failure is the caller's.
 */
async function ownConnection() {
  const connection = await db.pool.connect();
  try {
    const pid = (await connection.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    return { connection, pid };
  } catch (error) {
    connection.release(error instanceof Error ? error : true);
    throw error;
  }
}

/**
 * A reader on its own connection that stops right after an aggregate reads which old-reference sources are still
 * answerable, until `resume()`. `pool` runs the aggregate statement by statement on that connection, and the reader
 * keeps the connection for as long as the test: a client `pool.connect()` hands out is that same connection, so its
 * `release()` returns nothing, and the unwind ends any transaction left open there and returns it. `client` is the
 * connection itself, for a caller that holds the transaction and returns it with `client.release()`. Once returned,
 * the reader refuses further statements rather than running them on a connection the pool may have lent out again.
 */
async function pausedReader() {
  const { connection, pid } = await ownConnection();
  let reached!: () => void, resume!: () => void;
  const atSourceState = new Promise<void>((resolve) => { reached = resolve; });
  const resumed = new Promise<void>((resolve) => { resume = resolve; });
  let paused = false, released = false;
  let reading: Promise<unknown> = Promise.resolve();
  const release = (error?: Error) => { if (!released) { released = true; connection.release(error); } };
  resumes.push(() => resume());
  unwind.push(async () => {
    await reading.catch(() => {});
    if (released) return;
    // A connection that cannot end its transaction is destroyed, never returned with one still open.
    const failed = await connection.query("ROLLBACK").then(() => undefined, (error: unknown) => error instanceof Error ? error : new Error(String(error)));
    release(failed);
  });
  const query = async (text: string, params?: unknown[]) => {
    if (released) throw new Error("the paused reader's connection was already returned");
    const result = await connection.query(text, params);
    if (!paused && /FROM sessions WHERE space_id=\$1 AND id = ANY\(\$2::varchar\[\]\) AND purged_at IS NULL/.test(text)) {
      paused = true; reached(); await resumed;
    }
    return result;
  };
  const client = { query, release: () => release() };
  const pool = { query, connect: async () => ({ query, release: () => {} }) } as unknown as typeof db.pool;
  /** Resolves once `read` (started on this reader) stopped there, or rejects with its own failure before it got there. */
  const reachedBy = (read: Promise<unknown>) => {
    reading = read;
    return Promise.race([atSourceState, read.then(() => { throw new Error("the read never reached the source state"); })]);
  };
  return { pid, client, pool, reachedBy, resume };
}

/** Starts `work` on other connections and resolves once it finished or waits on a lock `holderPid` holds (`waited`). */
async function whileReaderPaused<T>(holderPid: number, work: () => Promise<T>) {
  let settled = false;
  const done = work().finally(() => { settled = true; });
  done.catch(() => {});
  beside.push(done);
  await waitForBlockedBy(db.pool, holderPid, { settled: () => settled });
  return { waited: !settled, done };
}

/** The real purge pass on its own connection, stopped inside a purge transaction once it deleted the attachment history. */
async function pausedPurge() {
  const { connection, pid } = await ownConnection();
  let reached!: () => void, resume!: () => void;
  const atRemoval = new Promise<void>((resolve) => { reached = resolve; });
  const resumed = new Promise<void>((resolve) => { resume = resolve; });
  let paused = false, released = false;
  const done = () => { if (!released) { released = true; connection.release(); } };
  let purging: Promise<unknown> = Promise.resolve();
  // Resumed, the purge ends its own transaction and returns the connection; one never taken is returned here.
  resumes.push(() => resume());
  unwind.push(async () => { await purging.catch(() => {}); done(); });
  const client = {
    query: async (text: string, params?: unknown[]) => {
      const result = await connection.query(text, params);
      if (!paused && text.startsWith("DELETE FROM message_input_parts")) { paused = true; reached(); await resumed; }
      return result;
    },
    release: done,
  };
  const pool = { query: (text: string, params?: unknown[]) => db.pool.query(text, params), connect: async () => client } as unknown as typeof db.pool;
  purging = purgeExpiredRoomConversations(pool);
  return { pid, done: purging, atRemoval, resume };
}

describe("sensitiveConversationReads", () => {
  it("keeps every real mailbox owner and never counts a later instructing person's inherited read as their own", async () => {
    const session = await conversation();
    await run(session, owner, [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: owner }]);
    // The peer's later turn inherited the owner's read, recorded with the owner's id.
    await run(session, peer, [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: owner }]);
    let found = await sensitiveConversationReads(db.pool, space, session);
    expect(found).toEqual({ reads: [gmail(owner)], complete: true });
    // A second owner's own read in the same conversation (a multi-owner conversation).
    await run(session, peer, [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: peer }, { plugin_id: "plugin_x", data_class: "personal", owner_user_id: peer }]);
    found = await sensitiveConversationReads(db.pool, space, session);
    expect(found.complete).toBe(true);
    expect(sorted(found.reads)).toEqual(sorted([gmail(owner), gmail(peer)]));
  });

  it("resolves entries written before owners were recorded from the Run's own read log, otherwise as unknown", async () => {
    const own = await conversation();
    await run(own, owner, [{ plugin_id: "core:gmail", data_class: "sensitive" }], owner);
    expect(await sensitiveConversationReads(db.pool, space, own)).toEqual({ reads: [gmail(owner)], complete: true });
    // An old inherited entry of the peer's turn: the peer read nothing, so the owner is unknown, never the peer.
    const inherited = await conversation();
    await run(inherited, peer, [{ plugin_id: "core:gmail", data_class: "sensitive" }]);
    expect(await sensitiveConversationReads(db.pool, space, inherited)).toEqual({ reads: [gmail(null)], complete: true });
    // The peer's own read log does not prove it either when the conversation already held reads it may have
    // inherited (an earlier Run's, here the owner's), nor when the Run logged anybody else's data as well.
    const mixed = await conversation();
    await run(mixed, owner, [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: owner }]);
    await run(mixed, peer, [{ plugin_id: "core:gmail", data_class: "sensitive" }], peer);
    expect(sorted((await sensitiveConversationReads(db.pool, space, mixed)).reads)).toEqual(sorted([gmail(owner), gmail(null)]));
    const twoLogs = await conversation();
    const both = await run(twoLogs, peer, [{ plugin_id: "core:gmail", data_class: "sensitive" }], peer);
    await db.pool.query(`INSERT INTO agent_data_read_logs (id,space_id,owner_user_id,run_id,agent_id,action_id,resource_type,resource_ids_json,data_class,grant_id,accessed_at)
      VALUES ($1,$2,$3,$4,$5,'source.gmail.mail.read','gmail_message','[]'::jsonb,'sensitive',NULL,now())`, [randomUUID(), space, owner, both, agent]);
    expect(await sensitiveConversationReads(db.pool, space, twoLogs)).toEqual({ reads: [gmail(null)], complete: true });
  });

  it("aggregates every Run and message of a long conversation, not only its first rows", async () => {
    const session = await conversation();
    for (let i = 0; i < 105; i += 1) await run(session, owner, [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: owner }]);
    await run(session, peer, [{ plugin_id: "core:gmail_digest", data_class: "sensitive", owner_user_id: peer }]);
    // 120 ordinary references (recorded as holding none), then the shared Gmail text of a third person.
    await seedConversationMessages(db.pool, { space, session, messages: Array.from({ length: 120 }, () => referenceMessage(session, [], 2)) });
    await seedConversationMessages(db.pool, { space, session, messages: [sharedMessage(spaceOwner, [{ plugin_id: "core:gmail", owner_user_id: spaceOwner }], 2)] });
    const found = await sensitiveConversationReads(db.pool, space, session);
    expect(found.complete).toBe(true);
    expect(sorted(found.reads)).toEqual(sorted([gmail(owner), { pluginId: "core:gmail_digest", ownerUserId: peer }, gmail(spaceOwner)]));
  });

  it("checks an old reference against its source, across hops, and is incomplete when that source is gone", async () => {
    const mail = await conversation();
    await run(mail, owner, [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: owner }]);
    const middle = await conversation();
    await seedConversationMessages(db.pool, { space, session: middle, messages: [referenceMessage(mail)] });
    const last = await conversation();
    await seedConversationMessages(db.pool, { space, session: last, messages: [referenceMessage(middle)] });
    expect(await sensitiveConversationReads(db.pool, space, last)).toEqual({ reads: [gmail(owner)], complete: true });
    // A new reference records what its source held (here none), so the source is not consulted again.
    const recorded = await conversation();
    await seedConversationMessages(db.pool, { space, session: recorded, messages: [referenceMessage(mail, [], 2)] });
    expect(await sensitiveConversationReads(db.pool, space, recorded)).toEqual({ reads: [], complete: true });
    // An old list (no version) is not taken at its word: an empty one is checked against the source...
    const oldEmpty = await conversation();
    await seedConversationMessages(db.pool, { space, session: oldEmpty, messages: [referenceMessage(mail, [])] });
    expect(await sensitiveConversationReads(db.pool, space, oldEmpty)).toEqual({ reads: [gmail(owner)], complete: true });
    // ...an entry found there with the same owner is verified...
    const oldVerified = await conversation();
    await seedConversationMessages(db.pool, { space, session: oldVerified, messages: [referenceMessage(mail, [{ plugin_id: "core:gmail", owner_user_id: owner }])] });
    expect(await sensitiveConversationReads(db.pool, space, oldVerified)).toEqual({ reads: [gmail(owner)], complete: true });
    // ...and one the source does not hold (another owner, another read) cannot be: unknown owner, incomplete.
    const oldUnverified = await conversation();
    await seedConversationMessages(db.pool, { space, session: oldUnverified, messages: [referenceMessage(mail, [{ plugin_id: "core:gmail", owner_user_id: peer }])] });
    let found = await sensitiveConversationReads(db.pool, space, oldUnverified);
    expect(found.complete).toBe(false);
    expect(sorted(found.reads)).toEqual(sorted([gmail(owner), gmail(null)]));
    // An old list whose source is gone keeps its entries as unknown-owner reads and is incomplete.
    const oldOrphan = await conversation();
    await seedConversationMessages(db.pool, { space, session: oldOrphan, messages: [referenceMessage(randomUUID(), [{ plugin_id: "plugin_x", owner_user_id: owner }])] });
    expect(await sensitiveConversationReads(db.pool, space, oldOrphan)).toEqual({ reads: [{ pluginId: "plugin_x", ownerUserId: null }], complete: false });
    // Old shared text has nothing to be checked against (its source Run may have held others' reads).
    const oldShared = await conversation();
    await seedConversationMessages(db.pool, { space, session: oldShared, messages: [sharedMessage(owner, [{ plugin_id: "core:gmail", owner_user_id: owner }]), sharedMessage(owner)] });
    found = await sensitiveConversationReads(db.pool, space, oldShared);
    expect(found).toEqual({ reads: [gmail(null)], complete: false });
    const orphan = await conversation();
    await seedConversationMessages(db.pool, { space, session: orphan, messages: [referenceMessage(randomUUID())] });
    expect(await sensitiveConversationReads(db.pool, space, orphan)).toEqual({ reads: [], complete: false });
  });

  it("is incomplete for more distinct reads than a copy can carry or a malformed entry, and a new Run then inherits an unknown-owner read", async () => {
    const many = await conversation();
    await run(many, owner, Array.from({ length: 101 }, (_, i) => ({ plugin_id: `plugin_${i}`, data_class: "sensitive", owner_user_id: owner })));
    const found = await sensitiveConversationReads(db.pool, space, many);
    expect(found).toMatchObject({ complete: false });
    expect(found.reads).toHaveLength(100);
    expect(inheritedReads(found)).toContainEqual(UNRESOLVED_SENSITIVE_READ);
    const malformed = await conversation();
    await seedConversationMessages(db.pool, { space, session: malformed, messages: [referenceMessage(many, [{ plugin_id: 7, owner_user_id: owner }], 2)] });
    expect(await sensitiveConversationReads(db.pool, space, malformed)).toEqual({ reads: [], complete: false });
    // Malformed read metadata anywhere is never read as "no reads".
    const malformedCases: { messages?: unknown[]; runReads?: unknown; taint?: unknown }[] = [
      { messages: [referenceMessage(many, { plugin_id: "core:gmail" }, 2)] },
      { messages: [referenceMessage(many, null, 2)] },
      { messages: [referenceMessage(many, [], 3)] },
      { messages: [referenceMessage(many, [{ plugin_id: "core:gmail" }], 2)] },
      { messages: [sharedMessage(owner, "core:gmail", 2)] },
      { runReads: { plugin_id: "core:gmail", data_class: "sensitive" } },
      { runReads: ["core:gmail"] },
      { runReads: [{ plugin_id: "core:gmail", data_class: "secret" }] },
      { taint: { plugin_reads: [] } },
    ];
    for (const item of malformedCases) {
      const session = await conversation();
      if (item.messages) await seedConversationMessages(db.pool, { space, session, messages: item.messages as never });
      if (item.runReads !== undefined) await run(session, owner, item.runReads as unknown[]);
      if (item.taint !== undefined) {
        const id = await run(session, owner, []);
        await db.pool.query(`UPDATE runs SET context_taint_json=$2::jsonb WHERE id=$1`, [id, JSON.stringify(item.taint)]);
      }
      expect((await sensitiveConversationReads(db.pool, space, session)).complete, JSON.stringify(item)).toBe(false);
    }
    expect(inheritedReads({ reads: [], complete: false })).toEqual([UNRESOLVED_SENSITIVE_READ]);
    expect(inheritedReads({ reads: [gmail(owner)], complete: true })).toEqual([gmail(owner)]);
  });
});

describe("one malformed-taint rule for the current Run and its conversation", () => {
  const outward = { id: "task.create", side_effects: "durable" } as const;

  it("keeps outward-write, Memory and merge protection for any unparsable top-level taint, and leaves a Run with none untainted", async () => {
    for (const stored of ["null", "[]", "\"core:gmail\"", "7", JSON.stringify({ schema_version: 2, narrowest_visibility: "private" }),
      JSON.stringify({ schema_version: 1, narrowest_visibility: "public", plugin_reads: [] })]) {
      const session = await conversation();
      const id = await run(session, owner, []);
      await db.pool.query(`UPDATE runs SET context_taint_json=$2::jsonb WHERE id=$1`, [id, stored]);
      const current = await readRunContextTaint(db.pool, space, id);
      expect(current?.narrowest_visibility, stored).toBe("private");
      expect(hasSensitivePluginRead(current), stored).toBe(true);
      expect(hasProjectBoundRead(current, ["core:gmail"]), stored).toBe(true);
      expect((await sensitiveTaintEgressContext(db.pool, space, id, outward)).sensitive_plugin_read_taint, stored).toBe(true);
      // The conversation aggregate answers the same Run as incomplete, so a later Run inherits an unknown-owner read.
      const found = await sensitiveConversationReads(db.pool, space, session);
      expect(found.complete, stored).toBe(false);
      expect(inheritedReads(found)).toContainEqual(UNRESOLVED_SENSITIVE_READ);
      // Persisting more taint merges the conservative reading: the rewritten summary keeps the protection.
      await persistRunContextTaint(db.pool, { runId: id, spaceId: space, instructingUserId: owner, runVisibility: "space_shared", items: [] });
      const merged = (await db.pool.query<{ has_context_taint: boolean; context_taint_json: Record<string, unknown> }>(
        `SELECT has_context_taint, context_taint_json FROM runs WHERE id=$1`, [id])).rows[0]!;
      expect(merged.has_context_taint, stored).toBe(true);
      expect(merged.context_taint_json, stored).toMatchObject({ narrowest_visibility: "private", plugin_reads: [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: null }] });
      expect(hasProjectBoundRead(await readRunContextTaint(db.pool, space, id), ["core:gmail"])).toBe(true);
    }
    // No stored taint (SQL NULL) is the legal untainted state on both sides.
    const clean = await conversation();
    const plain = await run(clean, owner, []);
    await db.pool.query(`UPDATE runs SET has_context_taint=false, context_taint_json=NULL WHERE id=$1`, [plain]);
    expect(await readRunContextTaint(db.pool, space, plain)).toBeNull();
    expect((await sensitiveTaintEgressContext(db.pool, space, plain, outward)).sensitive_plugin_read_taint).toBe(false);
    expect(await sensitiveConversationReads(db.pool, space, clean)).toEqual({ reads: [], complete: true });
    await persistRunContextTaint(db.pool, { runId: plain, spaceId: space, instructingUserId: owner, runVisibility: "space_shared", items: [] });
    expect((await db.pool.query(`SELECT has_context_taint FROM runs WHERE id=$1`, [plain])).rows[0].has_context_taint).toBe(false);
    // A well-formed summary without reads stays without reads.
    const ordinary = await run(clean, owner, []);
    expect(hasSensitivePluginRead(await readRunContextTaint(db.pool, space, ordinary))).toBe(false);
    expect(await sensitiveConversationReads(db.pool, space, clean)).toEqual({ reads: [], complete: true });
  });

  it("proves an old entry's owner after earlier Runs that validly read nothing, never after an incomplete taint", async () => {
    /** An earlier Run of a new conversation with this stored taint, then the owner's Run with an old entry and its own read log. */
    async function after(stored: unknown) {
      const session = await conversation();
      const earlier = await run(session, peer, []);
      await db.pool.query(`UPDATE runs SET context_taint_json=$2::jsonb, created_at=created_at - interval '1 minute' WHERE id=$1`, [earlier, JSON.stringify(stored)]);
      const later = await run(session, owner, [{ plugin_id: "core:gmail", data_class: "sensitive" }], owner);
      return { conversation: await sensitiveConversationReads(db.pool, space, session), run: await runSensitiveReads(db.pool, space, later) };
    }
    // The ordinary synthetic history: an earlier summary without reads, as the writer stores it (no plugin_reads).
    for (const visibility of ["private", "selected_users", "space_shared"]) {
      const found = await after({ schema_version: 1, narrowest_visibility: visibility, input_owner_user_ids: [], non_instructing_owner_user_ids: [], personal_memory_grant_ids: [] });
      expect(found.conversation).toEqual({ reads: [gmail(owner)], complete: true });
      expect(found.run).toEqual({ reads: [gmail(owner)], complete: true });
    }
    // A non-object summary, missing schema_version, missing or JSON-null visibility: the earlier source is unknown, so is the owner.
    for (const stored of [[], { narrowest_visibility: "private" }, { schema_version: 1 }, { schema_version: 1, narrowest_visibility: null }, { schema_version: null, narrowest_visibility: "private" }]) {
      const found = await after(stored);
      expect(found.conversation).toEqual({ reads: [gmail(null)], complete: false });
      expect(found.run).toEqual({ reads: [gmail(null)], complete: true });
    }
  });

  it("tells an explicit JSON null in a recorded field from an absent field when checking old references", async () => {
    const mail = await conversation();
    await run(mail, owner, [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: owner }]);
    // Absent fields: an old reference, checked against its source.
    const absent = await conversation();
    await seedConversationMessages(db.pool, { space, session: absent, messages: [referenceMessage(mail)] });
    expect(await sensitiveConversationReads(db.pool, space, absent)).toEqual({ reads: [gmail(owner)], complete: true });
    // An explicit null list or version is malformed, never "no list" or "no version".
    for (const message of [referenceMessage(mail, null), referenceMessage(mail, [], null), referenceMessage(mail, [{ plugin_id: "core:gmail", owner_user_id: owner }], null),
      sharedMessage(owner, null), sharedMessage(owner, [], null)]) {
      const session = await conversation();
      await seedConversationMessages(db.pool, { space, session, messages: [message] });
      expect((await sensitiveConversationReads(db.pool, space, session)).complete, JSON.stringify(message.metadata)).toBe(false);
    }
  });
});

describe("Room references out of a conversation", () => {
  it("shares ordinary content normally, recording that it holds no private reads", async () => {
    const source = await conversation();
    const [said] = await seedConversationMessages(db.pool, { space, session: source, messages: [{ id: randomUUID(), role: "user", content: "Kitchen plan: tiles on Monday.", userId: owner }] });
    const target = await conversation();
    await new RoomService(config, db.pool).attachConversationReferences({ spaceId: space, userId: peer }, room, target, { references: [{ kind: "messages", id: source, item_ids: [said!] }] });
    const copied = (await db.pool.query<{ content: string; metadata_json: Record<string, any> }>(
      `SELECT content,metadata_json FROM messages WHERE session_id=$1 AND metadata_json->>'room_display'='reference'`, [target])).rows;
    expect(copied).toHaveLength(1);
    expect(copied[0]!.content).toContain("Kitchen plan: tiles on Monday.");
    expect(copied[0]!.metadata_json.reference).toMatchObject({ trust: "domain_approved", sensitive_reads: [], sensitive_reads_version: 2 });
    expect(copied[0]!.metadata_json.reference.source_project_id).toBeUndefined();
    // The source reading Gmail afterwards does not reach back into the copy already made.
    await run(source, owner, [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: owner }]);
    expect(await sensitiveConversationReads(db.pool, space, target)).toEqual({ reads: [], complete: true });
  });

  it("carries the source conversation's other source facts, so every later Run where the copy lands is weighed against them as in the source", async () => {
    const source = await conversation();
    // The owner's turn held their own private content, a personal plugin read of theirs and their Memory grant.
    const ownerTurn = await run(source, owner, []);
    const grant = randomUUID();
    await persistRunContextTaint(db.pool, { runId: ownerTurn, spaceId: space, instructingUserId: owner, runVisibility: "private",
      items: [{ ownerUserId: owner, visibility: "private" }], personalMemoryGrantIds: [grant],
      pluginReads: [{ plugin_id: "fixture_personal_plugin", data_class: "personal", owner_user_id: owner }] });
    const [said] = await seedConversationMessages(db.pool, { space, session: source, messages: [{ id: randomUUID(), role: "user", content: "Owner detail.", userId: owner }] });
    const facts = { ordinary_source_owner_user_ids: [owner], personal_memory_grant_ids: [grant], personal_reads: [{ plugin_id: "fixture_personal_plugin", owner_user_id: owner }] };

    // Copied by the peer to a conversation of the same Room: nobody gains access, and the copy records the facts.
    const target = await conversation();
    const rooms = new RoomService(config, db.pool);
    await rooms.attachConversationReferences({ spaceId: space, userId: peer }, room, target, { references: [{ kind: "messages", id: source, item_ids: [said!] }] });
    const provenance = async (session: string) => (await db.pool.query<{ metadata_json: Record<string, any> }>(
      `SELECT metadata_json FROM messages WHERE session_id=$1 AND metadata_json->>'room_display'='reference'`, [session])).rows[0]!.metadata_json.reference;
    expect(await provenance(target)).toMatchObject({ source_facts: facts, source_facts_version: 2, sensitive_reads: [] });
    expect(await conversationSourceFacts(db.pool, space, target)).toMatchObject({ ordinaryOwnerUserIds: [owner], personalMemoryGrantIds: [grant], complete: true });

    // A later Run of the peer there inherits them as that owner's: their content, their read, the grant.
    const runs = new PgRunRepository(db.pool, config);
    const later = async (session: string, by: string) => (await runs.createQueuedRun({ execution_kind: "agent", space_id: space, agent_id: agent,
      user_id: by, mode: "live", run_type: "agent", trigger_origin: "manual", visibility: "private", project_id: project, session_id: session })).id;
    const peerTaint = await readRunContextTaint(db.pool, space, await later(target, peer));
    expect(peerTaint).toMatchObject({ narrowest_visibility: "private", non_instructing_owner_user_ids: [owner], ordinary_owner_user_ids: [owner],
      personal_memory_grant_ids: [grant], plugin_reads: [{ plugin_id: "fixture_personal_plugin", data_class: "personal", owner_user_id: owner }] });
    // The owner's own later Run there: their content is no restriction on it; the read and the grant keep their provenance.
    expect(await readRunContextTaint(db.pool, space, await later(target, owner))).toMatchObject({ non_instructing_owner_user_ids: [],
      ordinary_owner_user_ids: [], personal_memory_grant_ids: [grant], plugin_reads: [expect.objectContaining({ owner_user_id: owner })] });

    // A copy of the copy keeps them, however many hops on.
    const [copied] = (await db.pool.query<{ id: string }>(`SELECT id FROM messages WHERE session_id=$1 AND metadata_json->>'room_display'='reference'`, [target])).rows;
    const third = await conversation();
    await rooms.attachConversationReferences({ spaceId: space, userId: peer }, room, third, { references: [{ kind: "messages", id: target, item_ids: [copied!.id] }] });
    expect((await provenance(third)).source_facts).toMatchObject({ ordinary_source_owner_user_ids: [owner], personal_memory_grant_ids: [grant] });
  });

  it("reads summaries written before the current attachment classification against the trusted attachment history, in the conversation and across copies", async () => {
    const legacyTurn = async (session: string, extra: Record<string, unknown>) => {
      const id = await run(session, owner, []);
      await db.pool.query(`UPDATE runs SET context_taint_json=$2::jsonb WHERE id=$1`, [id, JSON.stringify({ schema_version: 1, narrowest_visibility: "private",
        input_owner_user_ids: [owner], non_instructing_owner_user_ids: [], ordinary_owner_user_ids: [], personal_memory_grant_ids: [], ...extra })]);
      return id;
    };
    const say = async (session: string) => (await seedConversationMessages(db.pool, { space, session, messages: [{ id: randomUUID(), role: "user", content: "See this.", userId: owner }] }))[0]!;
    // The owner's message carried a claimed image: content of theirs that an older summary took for the turn's framing.
    const attachImage = async (session: string) => {
      const said = await say(session), media = randomUUID(), sha = "a".repeat(64);
      await db.pool.query(`INSERT INTO conversation_input_media (id,space_id,owner_user_id,filename,media_type,byte_size,sha256,storage_path,lifecycle,message_id,expires_at,claimed_at,created_at)
        VALUES ($1,$2,$3,'photo.png','image/png',1,$4,'media/photo.png','claimed',$5,now()+interval '1 day',now(),now())`, [media, space, owner, sha, said]);
      await db.pool.query(`INSERT INTO message_input_parts (id,space_id,session_id,message_id,position,kind,media_id,display_name,media_type,byte_size,sha256)
        VALUES ($1,$2,$3,$4,0,'image',$5,'photo.png','image/png',1,$6)`, [randomUUID(), space, session, said, media, sha]);
      return said;
    };
    const owners = async (session: string) => conversationSourceFacts(db.pool, space, session);

    // An unmarked empty list is not proof: the history decides. Text only, it holds; with the image, the owner counts.
    const textOnly = await conversation();
    await legacyTurn(textOnly, { ordinary_source_owner_user_ids: [] });
    await say(textOnly);
    expect(await owners(textOnly)).toMatchObject({ ordinaryOwnerUserIds: [], complete: true });
    const withImage = await conversation();
    const legacy = await legacyTurn(withImage, { ordinary_source_owner_user_ids: [] });
    const said = await attachImage(withImage);
    expect(await owners(withImage)).toMatchObject({ ordinaryOwnerUserIds: [owner], complete: true });
    // So is an older Room turn baseline, which was blind to images, and a summary from before the list.
    const baselineImage = await conversation();
    await legacyTurn(baselineImage, { room_reply_baseline_only: true });
    await attachImage(baselineImage);
    expect(await owners(baselineImage)).toMatchObject({ ordinaryOwnerUserIds: [owner] });
    const baselineText = await conversation();
    await legacyTurn(baselineText, { room_reply_baseline_only: true });
    expect(await owners(baselineText)).toMatchObject({ ordinaryOwnerUserIds: [] });
    // A list marked with the current classification is complete as written.
    const marked = await conversation();
    await legacyTurn(marked, { ordinary_source_owner_user_ids: [], ordinary_source_owners_version: ORDINARY_SOURCE_OWNERS_VERSION });
    await attachImage(marked);
    expect(await owners(marked)).toMatchObject({ ordinaryOwnerUserIds: [] });

    // The same conversation: the peer's later Run inherits the owner's attached content as another person's.
    const runs = new PgRunRepository(db.pool, config);
    const later = async (session: string, by: string) => (await runs.createQueuedRun({ execution_kind: "agent", space_id: space, agent_id: agent,
      user_id: by, mode: "live", run_type: "agent", trigger_origin: "manual", visibility: "private", project_id: project, session_id: session })).id;
    expect(await readRunContextTaint(db.pool, space, await later(withImage, peer))).toMatchObject({ non_instructing_owner_user_ids: [owner], ordinary_owner_user_ids: [owner] });
    expect(await readRunContextTaint(db.pool, space, await later(textOnly, peer))).toBeNull();
    // Rewriting the older summary records the history's answer under the current mark.
    await persistRunContextTaint(db.pool, { runId: legacy, spaceId: space, instructingUserId: owner, runVisibility: "private", items: [] });
    expect(await readRunContextTaint(db.pool, space, legacy)).toMatchObject({ ordinary_source_owner_user_ids: [owner], ordinary_source_owners_version: ORDINARY_SOURCE_OWNERS_VERSION });

    // Copies: a new one records the corrected facts under the current version.
    const rooms = new RoomService(config, db.pool);
    const target = await conversation();
    await rooms.attachConversationReferences({ spaceId: space, userId: peer }, room, target, { references: [{ kind: "messages", id: withImage, item_ids: [said] }] });
    const stored = (await db.pool.query<{ metadata_json: Record<string, any> }>(
      `SELECT metadata_json FROM messages WHERE session_id=$1 AND metadata_json->>'room_display'='reference'`, [target])).rows[0]!.metadata_json.reference;
    expect(stored).toMatchObject({ source_facts: { ordinary_source_owner_user_ids: [owner] }, source_facts_version: SOURCE_FACTS_VERSION, sensitive_reads: [] });
    expect((await readRunContextTaint(db.pool, space, await later(target, peer)))?.non_instructing_owner_user_ids).toEqual([owner]);
    // One recorded from older summaries (`1`) still counts, and is answered by its source as well; gone, it is incomplete.
    const recordedEmpty = (sourceId: string, version: number) => {
      const message = referenceMessage(sourceId, [], 2);
      Object.assign(message.metadata.reference, { source_facts: { ordinary_source_owner_user_ids: [], personal_memory_grant_ids: [], personal_reads: [] }, source_facts_version: version });
      return message;
    };
    const copiedOld = await conversation();
    await seedConversationMessages(db.pool, { space, session: copiedOld, messages: [recordedEmpty(withImage, 1)] });
    expect(await owners(copiedOld)).toMatchObject({ ordinaryOwnerUserIds: [owner], complete: true });
    const copiedCurrent = await conversation();
    await seedConversationMessages(db.pool, { space, session: copiedCurrent, messages: [recordedEmpty(withImage, SOURCE_FACTS_VERSION)] });
    expect(await owners(copiedCurrent)).toMatchObject({ ordinaryOwnerUserIds: [], complete: true });
    const orphaned = await conversation();
    await seedConversationMessages(db.pool, { space, session: orphaned, messages: [recordedEmpty(randomUUID(), 1)] });
    expect(await owners(orphaned)).toMatchObject({ complete: false });
    expect((await conversationInheritance(db.pool, space, orphaned)).reads).toEqual([UNRESOLVED_SENSITIVE_READ]);
    // Older shared Gmail text recorded under `1` counts its sender too.
    const sharedOld = await conversation();
    const text = sharedMessage(peer, [], 2);
    Object.assign(text.metadata, { source_facts: { ordinary_source_owner_user_ids: [], personal_memory_grant_ids: [], personal_reads: [] }, source_facts_version: 1 });
    await seedConversationMessages(db.pool, { space, session: sharedOld, messages: [text] });
    expect(await owners(sharedOld)).toMatchObject({ ordinaryOwnerUserIds: [peer], complete: true });

    // The inheritance record is the server's: a Room reader sees the copy and its source link, nothing about whose data it held.
    for (const reader of [peer, owner]) {
      const [read] = (await new PgSessionRepository(db.pool).listRoomMessages(space, reader, room, target, 50, 0))!;
      const reference = (read!.metadata_json as Record<string, any>).reference;
      expect(reference).toMatchObject({ kind: "messages", source_id: withImage, item_ids: [said] });
      for (const key of ["sensitive_reads", "sensitive_reads_version", "source_facts", "source_facts_version", "source_project_id"]) expect(reference).not.toHaveProperty(key);
    }
  });

  it("never reads a malformed Run summary as nothing, also where the reads stop at a recorded copy and only the facts follow its source", async () => {
    const bad = await conversation();
    const turn = await run(bad, owner, []);
    // A grant list with a bad entry: dropping it would read the grant as absent.
    await db.pool.query(`UPDATE runs SET context_taint_json=$2::jsonb WHERE id=$1`, [turn, JSON.stringify({ schema_version: 1, narrowest_visibility: "private",
      input_owner_user_ids: [owner], non_instructing_owner_user_ids: [], ordinary_owner_user_ids: [], personal_memory_grant_ids: [42] })]);
    expect(await readRunContextTaint(db.pool, space, turn)).toMatchObject({ plugin_reads: [UNRESOLVED_PLUGIN_READ] });
    expect(await conversationSourceFacts(db.pool, space, bad)).toMatchObject({ complete: false });
    // A copy whose reads list is current (so the reads aggregate does not visit its source) but which predates facts:
    // the facts follow the source, find the malformed summary, and the answer is incomplete.
    const copied = await conversation();
    const [reference] = await seedConversationMessages(db.pool, { space, session: copied, messages: [referenceMessage(bad, [], 2)] });
    expect(await sensitiveConversationReads(db.pool, space, copied)).toEqual({ reads: [], complete: true });
    expect(await conversationSourceFacts(db.pool, space, copied)).toMatchObject({ complete: false });
    expect((await conversationInheritance(db.pool, space, copied)).reads).toEqual([UNRESOLVED_SENSITIVE_READ]);
    const target = await conversation();
    await expect(new RoomService(config, db.pool).attachConversationReferences({ spaceId: space, userId: owner }, room, target, { references: [{ kind: "messages", id: copied, item_ids: [reference!] }] }))
      .rejects.toMatchObject({ statusCode: 409, responseBody: { code: "reference_source_facts_unresolved" } });
  });

  it("answers an old copy by its source, and refuses a copy, or inherits an unknown-owner read, when the facts cannot be determined", async () => {
    const source = await conversation();
    const ownerTurn = await run(source, owner, []);
    await persistRunContextTaint(db.pool, { runId: ownerTurn, spaceId: space, instructingUserId: owner, runVisibility: "private", items: [{ ownerUserId: owner, visibility: "private" }] });
    // A reference from before source facts were recorded (its reads list is current): answered by its source.
    const withOld = await conversation();
    await seedConversationMessages(db.pool, { space, session: withOld, messages: [referenceMessage(source, [], 2)] });
    expect(await conversationSourceFacts(db.pool, space, withOld)).toMatchObject({ ordinaryOwnerUserIds: [owner], complete: true });
    expect((await conversationInheritance(db.pool, space, withOld)).reads).toEqual([]);

    // A recorded facts list that is malformed is never read as none: the reads are complete, the facts are not.
    const malformed = await conversation();
    const broken = referenceMessage(source, [], 2);
    (broken.metadata.reference as Record<string, unknown>).source_facts = { ordinary_source_owner_user_ids: "nobody" };
    (broken.metadata.reference as Record<string, unknown>).source_facts_version = 1;
    const [, said] = await seedConversationMessages(db.pool, { space, session: malformed, messages: [broken, { id: randomUUID(), role: "user", content: "Anything.", userId: owner }] });
    expect(await sensitiveConversationReads(db.pool, space, malformed)).toEqual({ reads: [], complete: true });
    expect(await conversationSourceFacts(db.pool, space, malformed)).toMatchObject({ complete: false });
    // A new Run there inherits an unknown-owner read, so outward writes stay refused.
    expect((await conversationInheritance(db.pool, space, malformed)).reads).toEqual([UNRESOLVED_SENSITIVE_READ]);
    // And it is not copied on.
    const target = await conversation();
    await expect(new RoomService(config, db.pool).attachConversationReferences({ spaceId: space, userId: owner }, room, target, { references: [{ kind: "messages", id: malformed, item_ids: [said!] }] }))
      .rejects.toMatchObject({ statusCode: 409, responseBody: { code: "reference_source_facts_unresolved" } });
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM messages WHERE session_id=$1`, [target])).rows[0].n).toBe(0);
  });

  it("answers an old copy whose source was purged to a tombstone as unverifiable, and keeps a pure shared source's copy writable", async () => {
    // Copies made before the attachment classification: a current reads list beside facts recorded under `1`, and one
    // from before facts were recorded at all. Both are answered by their source.
    const oldCopies = async (sourceId: string) => {
      const recorded = await conversation();
      const message = referenceMessage(sourceId, [], 2);
      Object.assign(message.metadata.reference, { source_facts: { ordinary_source_owner_user_ids: [], personal_memory_grant_ids: [], personal_reads: [] }, source_facts_version: 1 });
      const [copied] = await seedConversationMessages(db.pool, { space, session: recorded, messages: [message, { id: randomUUID(), role: "user", content: "Noted.", userId: peer }] });
      const unrecorded = await conversation();
      await seedConversationMessages(db.pool, { space, session: unrecorded, messages: [referenceMessage(sourceId, [], 2)] });
      return { recorded, unrecorded, copied: copied! };
    };
    const runs = new PgRunRepository(db.pool, config);
    const later = async (session: string) => (await runs.createQueuedRun({ execution_kind: "agent", space_id: space, agent_id: agent,
      user_id: peer, mode: "live", run_type: "agent", trigger_origin: "manual", visibility: "private", project_id: project, session_id: session })).id;

    // The source: the owner's image went out with their turn.
    const source = await conversation();
    const sourceRun = await legacyTurn(source);
    await ownerImage(source);
    const copies = await oldCopies(source);
    for (const session of [copies.recorded, copies.unrecorded]) {
      expect(await conversationSourceFacts(db.pool, space, session), session).toMatchObject({ ordinaryOwnerUserIds: [owner], complete: true });
    }

    // A pure shared source (text only, never purged) stays answerable: its copies hold nothing, a later Run is untainted.
    const shared = await conversation();
    await legacyTurn(shared);
    await say(shared);
    const sharedCopies = await oldCopies(shared);

    // The source is trashed and purged after its window. Its Run is kept, so the session stays as a tombstone, with
    // its attachment parts deleted and its messages' metadata cleared: the history that answered the old summary is gone.
    await trash(source, "31 days");
    await expect(purgeExpiredRoomConversations(db.pool)).resolves.toMatchObject({ removed: 0, tombstoned: 1, failed: 0 });
    expect((await db.pool.query(`SELECT purged_at IS NOT NULL AS purged FROM sessions WHERE id=$1`, [source])).rows[0]).toEqual({ purged: true });
    expect((await db.pool.query(`SELECT session_id, context_taint_json IS NOT NULL AS tainted FROM runs WHERE id=$1`, [sourceRun])).rows[0]).toEqual({ session_id: source, tainted: true });
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM message_input_parts WHERE session_id=$1`, [source])).rows[0].n).toBe(0);

    // Both old copies are now unverifiable, never "no attachment owner".
    for (const session of [copies.recorded, copies.unrecorded]) {
      expect(await sensitiveConversationReads(db.pool, space, session), session).toEqual({ reads: [], complete: true });
      expect(await conversationSourceFacts(db.pool, space, session), session).toMatchObject({ complete: false });
      expect((await conversationInheritance(db.pool, space, session)).reads, session).toEqual([UNRESOLVED_SENSITIVE_READ]);
      // A later Run there inherits an unknown-owner read, so Gmail-derived Project writes stay refused.
      const joined = await later(session);
      expect((await readRunContextTaint(db.pool, space, joined))?.plugin_reads, session).toEqual([UNRESOLVED_PLUGIN_READ]);
      expect(await sensitiveTaintEgressContext(db.pool, space, joined, { id: "task.create", side_effects: "durable" }), session)
        .toEqual({ sensitive_plugin_read_taint: true, outward_action: true });
    }
    // An old reads list is answered by the source too: purged, it is incomplete as well.
    const oldReads = await conversation();
    await seedConversationMessages(db.pool, { space, session: oldReads, messages: [referenceMessage(source, [])] });
    expect(await sensitiveConversationReads(db.pool, space, oldReads)).toMatchObject({ complete: false });
    // And the copy is not copied on.
    const target = await conversation();
    await expect(new RoomService(config, db.pool).attachConversationReferences({ spaceId: space, userId: peer }, room, target, { references: [{ kind: "messages", id: copies.recorded, item_ids: [copies.copied] }] }))
      .rejects.toMatchObject({ statusCode: 409, responseBody: { code: "reference_source_facts_unresolved" } });

    // The untouched pure shared source still answers its copies completely.
    for (const session of [sharedCopies.recorded, sharedCopies.unrecorded]) {
      expect(await conversationSourceFacts(db.pool, space, session), session).toMatchObject({ ordinaryOwnerUserIds: [], personalMemoryGrantIds: [], personalReads: [], complete: true });
      expect((await conversationInheritance(db.pool, space, session)).reads, session).toEqual([]);
      expect(await readRunContextTaint(db.pool, space, await later(session)), session).toBeNull();
    }
    await new RoomService(config, db.pool).attachConversationReferences({ spaceId: space, userId: peer }, room, target, { references: [{ kind: "messages", id: sharedCopies.recorded, item_ids: [sharedCopies.copied] }] });
    expect(await conversationSourceFacts(db.pool, space, target)).toMatchObject({ ordinaryOwnerUserIds: [], complete: true });
  });

  it("answers a source racing its purge from its whole history or as unverifiable, and never makes the purge wait", async () => {
    // The owner's shared Gmail text in a conversation that keeps a tombstone (its Run), and an old copy out of it
    // that only that source can answer.
    const mail = await conversation();
    await run(mail, owner, []);
    await seedConversationMessages(db.pool, { space, session: mail, messages: [sharedMessage(owner, [{ plugin_id: "core:gmail", owner_user_id: owner }], 2)] });
    const mailCopy = await conversation();
    await seedConversationMessages(db.pool, { space, session: mailCopy, messages: [referenceMessage(mail, [])] });
    expect(await sensitiveConversationReads(db.pool, space, mailCopy)).toEqual({ reads: [gmail(owner)], complete: true });
    // The owner's image answering an older summary, and a copy without recorded facts.
    const image = await conversation();
    await legacyTurn(image);
    await ownerImage(image);
    const imageCopy = await conversation();
    await seedConversationMessages(db.pool, { space, session: imageCopy, messages: [referenceMessage(image, [], 2)] });
    expect(await conversationSourceFacts(db.pool, space, imageCopy)).toMatchObject({ ordinaryOwnerUserIds: [owner], complete: true });

    // The reads aggregate statement by statement (a pool caller) has found the source unpurged when the purge runs.
    // Nothing holds the purge back; the history read afterwards is the purged remainder, and the check after the
    // reads sees the purge, so the answer is unverifiable, never "no reads".
    await trash(mail, "31 days");
    const reads = await pausedReader();
    const readsAnswer = sensitiveConversationReads(reads.pool, space, mailCopy);
    await reads.reachedBy(readsAnswer);
    const mailPurge = await whileReaderPaused(reads.pid, () => purgeExpiredRoomConversations(db.pool));
    expect(mailPurge.waited).toBe(false);
    await expect(mailPurge.done).resolves.toEqual({ removed: 0, tombstoned: 1, failed: 0 });
    reads.resume();
    expect(await readsAnswer).toEqual({ reads: [], complete: false });
    expect((await conversationInheritance(db.pool, space, mailCopy)).reads).toEqual([UNRESOLVED_SENSITIVE_READ]);

    // The inheritance a joining Run records, inside a caller's transaction: the purge commits between the source's
    // state and its attachment history. The facts check sees it, so the Run inherits an unknown-owner read, and the
    // purge waited on nothing the reader holds.
    await trash(image, "31 days");
    const facts = await pausedReader();
    await facts.client.query("BEGIN");
    const inherited = conversationInheritance(facts.client, space, imageCopy);
    await facts.reachedBy(inherited);
    const imagePurge = await whileReaderPaused(facts.pid, () => purgeExpiredRoomConversations(db.pool));
    expect(imagePurge.waited).toBe(false);
    await expect(imagePurge.done).resolves.toEqual({ removed: 0, tombstoned: 1, failed: 0 });
    facts.resume();
    expect(await inherited).toMatchObject({ reads: [UNRESOLVED_SENSITIVE_READ] });
    await facts.client.query("COMMIT");
    facts.client.release();
    expect(await conversationSourceFacts(db.pool, space, imageCopy)).toMatchObject({ complete: false });

    // A purge already under way (its removals not committed) when the read arrives: the read neither waits for it nor
    // sees part of it, and answers from the whole history; once the purge commits, the source is unverifiable.
    const late = await conversation();
    await run(late, owner, []);
    await seedConversationMessages(db.pool, { space, session: late, messages: [sharedMessage(owner, [{ plugin_id: "core:gmail", owner_user_id: owner }], 2)] });
    const lateCopy = await conversation();
    await seedConversationMessages(db.pool, { space, session: lateCopy, messages: [referenceMessage(late, [])] });
    await trash(late, "31 days");
    const purge = await pausedPurge();
    await Promise.race([purge.atRemoval, purge.done.then(() => { throw new Error("the purge never reached the removal"); })]);
    const lateRead = await whileReaderPaused(purge.pid, () => sensitiveConversationReads(db.pool, space, lateCopy));
    expect(lateRead.waited).toBe(false);
    expect(await lateRead.done).toEqual({ reads: [gmail(owner)], complete: true });
    purge.resume();
    await expect(purge.done).resolves.toEqual({ removed: 0, tombstoned: 1, failed: 0 });
    expect(await sensitiveConversationReads(db.pool, space, lateCopy)).toMatchObject({ complete: false });
  });

  it("never locks a source: its turns, lifecycle and purge pass go on while a read lasts, and pure shared content stays writable", async () => {
    // Pure shared sources (text only, never purged): one active, one in the bin inside its window.
    const active = await conversation();
    await legacyTurn(active);
    await say(active);
    const binned = await conversation();
    await legacyTurn(binned);
    await say(binned);
    await trash(binned, "1 day");
    const copy = await conversation();
    await seedConversationMessages(db.pool, { space, session: copy, messages: [referenceMessage(active, [], 2), referenceMessage(binned, [], 2)] });
    const none = { ordinaryOwnerUserIds: [], personalMemoryGrantIds: [], personalReads: [] };

    const reader = await pausedReader();
    const answer = conversationSourceFacts(reader.pool, space, copy);
    await reader.reachedBy(answer);
    // The active source takes turns (the append lock is the row `FOR UPDATE`), the one in the bin takes its lifecycle
    // lock (restore, deletion, purge), and a purge pass finds nothing due: none of them waits for the reader.
    const meanwhile = await whileReaderPaused(reader.pid, async () => {
      await db.pool.query(`SELECT id FROM sessions WHERE id=$1 FOR UPDATE`, [active]);
      await say(active);
      await db.pool.query(`SELECT id FROM sessions WHERE id=$1 FOR UPDATE`, [binned]);
      return purgeExpiredRoomConversations(db.pool);
    });
    expect(meanwhile.waited).toBe(false);
    await expect(meanwhile.done).resolves.toEqual({ removed: 0, tombstoned: 0, failed: 0 });
    reader.resume();
    expect(await answer).toEqual({ ...none, complete: true });

    // Unpurged, both still answer their copy completely and a later Run there is untainted.
    expect(await conversationSourceFacts(db.pool, space, copy)).toEqual({ ...none, complete: true });
    expect(await sensitiveConversationReads(db.pool, space, copy)).toEqual({ reads: [], complete: true });
    expect(await conversationInheritance(db.pool, space, copy)).toEqual({ reads: [], ...none });
    const later = await new PgRunRepository(db.pool, config).createQueuedRun({ execution_kind: "agent", space_id: space, agent_id: agent,
      user_id: peer, mode: "live", run_type: "agent", trigger_origin: "manual", visibility: "private", project_id: project, session_id: copy });
    expect(await readRunContextTaint(db.pool, space, later.id)).toBeNull();
  });

  it("lets a restore commit first beside a joining Run's open transaction: no deadlock, its turns go on, and it answers completely", async () => {
    // A pure shared source in the bin, and an old copy of it in the same Project that only that source can answer.
    const source = await conversation();
    await legacyTurn(source);
    await say(source);
    await trash(source, "1 day");
    const copy = await conversation();
    await seedConversationMessages(db.pool, { space, session: copy, messages: [referenceMessage(source, [], 2)] });

    // A Run joins the copy in a caller's transaction and has found the source in the bin when the restore runs. The
    // restore locks the Project for its mutation, then the source row; the Run's insert takes the Project's key share
    // after its read. With the source unlocked by the read, the restore goes first and the Run follows it.
    const joining = await pausedReader();
    await joining.client.query("BEGIN");
    const queued = new PgRunRepository(joining.client as unknown as typeof db.pool, config).createQueuedRun({ execution_kind: "agent", space_id: space,
      agent_id: agent, user_id: peer, mode: "live", run_type: "agent", trigger_origin: "manual", visibility: "private", project_id: project, session_id: copy });
    await joining.reachedBy(queued);
    const restore = await whileReaderPaused(joining.pid, () => new RoomService(config, db.pool).restoreDeletedConversation({ spaceId: space, userId: spaceOwner }, room, source));
    expect(restore.waited).toBe(false);
    await restore.done;
    expect((await db.pool.query(`SELECT status FROM sessions WHERE id=$1`, [source])).rows[0]).toEqual({ status: "active" });
    joining.resume();
    const joined = await queued;
    // Before the Run's transaction ends, the restored source takes an ordinary turn without waiting on it.
    const turn = await whileReaderPaused(joining.pid, () => new PgSessionRepository(db.pool).addRoomUserMessage(space, peer, room, source, { content: "Back again." }));
    expect(turn.waited).toBe(false);
    await expect(turn.done).resolves.toMatchObject({ content: "Back again." });
    await joining.client.query("COMMIT");
    joining.client.release();
    // The restored source answered the Run completely: pure shared content, so the Run is untainted.
    expect(await readRunContextTaint(db.pool, space, joined.id)).toBeNull();
    expect(await conversationSourceFacts(db.pool, space, copy)).toMatchObject({ complete: true });
  });

  it("refuses to copy out of a conversation whose reads cannot all be determined", async () => {
    const source = await conversation();
    const [, said] = await seedConversationMessages(db.pool, { space, session: source, messages: [referenceMessage(randomUUID()), { id: randomUUID(), role: "user", content: "Anything.", userId: owner }] });
    const target = await conversation();
    await expect(new RoomService(config, db.pool).attachConversationReferences({ spaceId: space, userId: owner }, room, target, { references: [{ kind: "messages", id: source, item_ids: [said!] }] }))
      .rejects.toMatchObject({ statusCode: 409, responseBody: { code: "reference_sensitive_reads_unresolved" } });
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM messages WHERE session_id=$1`, [target])).rows[0].n).toBe(0);
  });
});
