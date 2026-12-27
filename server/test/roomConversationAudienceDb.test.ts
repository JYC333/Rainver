import { recentConversations } from "../src/modules/sessions/recentConversations.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { RoomService } from "../src/modules/rooms/service.js";
import { RoomRosterService } from "../src/modules/rooms/rosterService.js";
import { roomConversationPersonReads } from "../src/modules/rooms/personReads.js";
import { PgRoomRepository } from "../src/modules/rooms/repository.js";
import { PgSessionRepository } from "../src/modules/sessions/repository.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { listAgentMemoryForDispatch } from "../src/modules/memory/agentMemoryDelivery.js";
import { roomAudience } from "../src/modules/rooms/threadReferences.js";
import { visibleEgressGroups } from "../src/modules/crossSpaceRetrieval/egressNotificationPointers.js";
import { seedConversationMessages, seedProjectMainlineRoom, seedRun } from "./support/domainSeeds.js";
import { waitForBlockedBy } from "./support/lockWait.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

/**
 * Conversation audience (`.agent/modules/rooms.md`, "Conversation audience"):
 * an invitation that does not share history freezes the Room's existing
 * conversations to the people who could read them and opens one new
 * conversation the whole new audience reads.
 */
const db = useTestDatabase(import.meta.url, { max: 8 });
let testRoot: string | undefined;
let rooms: RoomService;
let roster: RoomRosterService;

const SPACE = "space-a";
const PROJECT = "project-a";
const owner = { spaceId: SPACE, userId: "owner" };
const member = { spaceId: SPACE, userId: "member" };
const newcomer = { spaceId: SPACE, userId: "newcomer" };
const later = { spaceId: SPACE, userId: "later" };
const page = { limit: 50, offset: 0 };

beforeAll(async () => {
  if (!db.available) return;
  testRoot = await mkdtemp(join(tmpdir(), "rainver-conversation-audience-"));
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: testRoot });
  rooms = new RoomService(config, db.pool);
  roster = new RoomRosterService(db.pool);
});

afterAll(async () => {
  if (testRoot) await rm(testRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  const people = [owner.userId, member.userId, newcomer.userId, later.userId];
  for (const id of people) {
    await db.pool.query(
      `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
       VALUES ($1::varchar, $1::varchar, 'active', now(), now(), $1::varchar || '@test.invalid', 'system')`,
      [id],
    );
  }
  await db.pool.query(
    `INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at)
     VALUES ($1, 'Team', 'team', 'owner', now(), now())`,
    [SPACE],
  );
  for (const id of people) {
    await db.pool.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'active', now(), now())`,
      [randomUUID(), SPACE, id, id === owner.userId ? "owner" : "member"],
    );
  }
  await db.pool.query(
    `INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at)
     VALUES ($1, $2, 'owner', 'Audience Project', 'active', now(), now())`,
    [PROJECT, SPACE],
  );
  await seedProjectMainlineRoom(db.pool, { space: SPACE, project: PROJECT, owner: owner.userId });
  for (const id of [member.userId, newcomer.userId, later.userId]) {
    await db.pool.query(
      `INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'member', 'active', now(), now())`,
      [randomUUID(), SPACE, PROJECT, id],
    );
  }
});

/** A limited Room of owner + member with one conversation that has history. */
async function seedRoomWithHistory(): Promise<{ roomId: string; oldId: string }> {
  const roomId = randomUUID();
  await db.pool.query(
    `INSERT INTO rooms (id, space_id, project_id, created_by_user_id, title, status, created_at, updated_at)
     VALUES ($1, $2, $3, 'owner', 'Limited', 'active', now(), now())`,
    [roomId, SPACE, PROJECT],
  );
  for (const [userId, role] of [[owner.userId, "owner"], [member.userId, "member"]] as const) {
    await db.pool.query(
      `INSERT INTO room_user_members (id, space_id, room_id, user_id, role, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'active', now(), now())`,
      [randomUUID(), SPACE, roomId, userId, role],
    );
  }
  const old = await new PgSessionRepository(db.pool).createRoomConversation({
    space_id: SPACE, room_id: roomId, project_id: PROJECT, project_folder_id: null,
    title: "Before the newcomer", metadata: { execution_setup_started: true },
  });
  await seedConversationMessages(db.pool, {
    space: SPACE, session: old.id,
    messages: [{ id: randomUUID(), role: "user", content: "something only we discussed", userId: owner.userId }],
  });
  return { roomId, oldId: old.id };
}

const notFound = { statusCode: 404 };

describe("conversation audience on invitation", () => {
  it("limits Recent and exact restoration to the same Room, Project and frozen audience", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { roomId, oldId } = await seedRoomWithHistory();
    const invite = await roster.inviteUser(owner, roomId, { user_id: newcomer.userId }) as { shared_conversation_id: string };
    const ids = async (user: string, id?: string) =>
      (await recentConversations(db.pool, SPACE, user, 20, 0, id)).items.map(row => row.id);
    expect(await ids(member.userId)).toEqual(expect.arrayContaining([oldId, invite.shared_conversation_id]));
    expect(await ids(newcomer.userId)).toEqual([invite.shared_conversation_id]);
    expect(await ids(newcomer.userId, oldId)).toEqual([]);
    expect(await ids(later.userId)).toEqual([]);
    await db.pool.query("UPDATE projects SET status='archived' WHERE id=$1", [PROJECT]);
    expect(await ids(member.userId)).toEqual([]);
    expect(await ids(member.userId, oldId)).toEqual([oldId]);
    await db.pool.query("UPDATE room_user_members SET status='removed' WHERE room_id=$1 AND user_id=$2", [roomId, member.userId]);
    expect(await ids(member.userId, oldId)).toEqual([]);
  });

  it("names a conversation in a member's content egress notice only within its frozen audience and its Room", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { roomId, oldId } = await seedRoomWithHistory();
    const invitation = await roster.inviteUser(owner, roomId, { user_id: newcomer.userId }) as { shared_conversation_id: string };
    // A WeChat lookup of each conversation, as its notice keeps it: one group per conversation.
    const groups = [oldId, invitation.shared_conversation_id].map(id => ({ root: [{ resource_type: "conversation", id }], named: [] }));
    const shown = async (userId: string) => (await visibleEgressGroups(db.pool, SPACE, userId, groups)).map(group => group.root[0]!.id);
    expect(await shown(member.userId)).toEqual([oldId, invitation.shared_conversation_id]);
    // The newcomer joined without the history: the earlier conversation is not theirs to be told about.
    expect(await shown(newcomer.userId)).toEqual([invitation.shared_conversation_id]);
    // A Project reader outside the limited Room hears of neither.
    expect(await shown(later.userId)).toEqual([]);
    // Leaving the Room withdraws the frozen conversation with it.
    await db.pool.query("UPDATE room_user_members SET status='removed' WHERE room_id=$1 AND user_id=$2", [roomId, member.userId]);
    expect(await shown(member.userId)).toEqual([]);
  });

  it("freezes existing conversations and opens a shared one when history is not shared", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { roomId, oldId } = await seedRoomWithHistory();
    const invitation = await roster.inviteUser(owner, roomId, { user_id: newcomer.userId }) as {
      status: string; share_history: boolean; shared_conversation_id: string | null;
    };
    expect(invitation).toMatchObject({ status: "active", share_history: false });
    const sharedId = invitation.shared_conversation_id;
    expect(sharedId).toEqual(expect.any(String));

    // The newcomer is in the Room, sees only the new conversation, and the old
    // one answers exactly as a missing one does.
    const newcomerList = await rooms.listConversations(newcomer, roomId, page);
    expect(newcomerList.items.map((item) => item.id)).toEqual([sharedId]);
    expect(newcomerList.total).toBe(1);
    await expect(rooms.listMessages(newcomer, roomId, oldId, page)).rejects.toMatchObject(notFound);
    await expect(rooms.listMessages(newcomer, roomId, randomUUID(), page)).rejects.toMatchObject(notFound);
    expect(await new PgSessionRepository(db.pool).getRoomConversation(SPACE, newcomer.userId, oldId)).toBeNull();
    const projectList = await rooms.listProjectConversations(newcomer, PROJECT, page);
    expect(projectList.items.map((item) => item.id)).toEqual([sharedId]);
    for (const status of ["archived", "deleted"] as const) {
      const other = await rooms.listConversations(newcomer, roomId, { ...page, status });
      expect(other.items).toEqual([]);
    }

    // The original members keep both, and each conversation names its real audience.
    const ownerList = await rooms.listConversations(owner, roomId, page);
    expect(new Set(ownerList.items.map((item) => item.id))).toEqual(new Set([oldId, sharedId]));
    const byId = new Map(ownerList.items.map((item) => [item.id, item]));
    expect(byId.get(oldId)?.audience).toEqual({ restricted: true, other_member_names: [member.userId] });
    expect(byId.get(sharedId!)?.audience).toEqual({ restricted: false, other_member_names: [member.userId, newcomer.userId].sort() });
    const ownerMessages = await rooms.listMessages(owner, roomId, oldId, page);
    expect(ownerMessages.items.map((item) => item.content)).toContain("something only we discussed");

    // The owner continues in the old conversation; what they add there stays
    // with the people it was frozen to.
    await seedConversationMessages(db.pool, {
      space: SPACE, session: oldId,
      messages: [{ id: randomUUID(), role: "user", content: "added after the invitation", userId: owner.userId }],
    });
    const memberMessages = await rooms.listMessages(member, roomId, oldId, page);
    expect(memberMessages.items.map((item) => item.content)).toContain("added after the invitation");
    await expect(rooms.listMessages(newcomer, roomId, oldId, page)).rejects.toMatchObject(notFound);

    // Who-already-saw-it answers per conversation, the Room's answer does not narrow.
    const room = (await new PgRoomRepository(db.pool).getRoomById(SPACE, roomId))!;
    expect((await roomAudience(db.pool, SPACE, room, oldId)).sort()).toEqual([member.userId, owner.userId].sort());
    expect((await roomAudience(db.pool, SPACE, room)).sort()).toEqual([member.userId, newcomer.userId, owner.userId].sort());

    // Lifecycle commands by id are refused like a missing conversation.
    await expect(rooms.setConversationArchived(newcomer, roomId, oldId, true)).rejects.toMatchObject(notFound);
  });

  it("returns an unchanged poll only while the viewer sees the same conversation activity", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { roomId, oldId } = await seedRoomWithHistory();
    const first = await rooms.listConversations(owner, roomId, { ...page, knownRevision: "" });
    const ordinary = await rooms.listConversations(owner, roomId, page);
    expect(first.items).toEqual(ordinary.items);
    expect(first.revision).toBeTruthy();
    const next = await rooms.listConversations(owner, roomId, { ...page, knownRevision: first.revision });
    expect(next).toMatchObject({ items: [], total: first.total, unchanged: true, revision: first.revision });
    await seedConversationMessages(db.pool, { space: SPACE, session: oldId,
      messages: [{ id: randomUUID(), role: "user", content: "new message", userId: owner.userId }] });
    const changed = await rooms.listConversations(owner, roomId, { ...page, knownRevision: next.revision });
    expect(changed.revision).not.toBe(first.revision);
    expect(changed.items[0].id).toBe(oldId);
  });

  it("answers a message page without its content only while the viewer would be given the same page", async ctx => {
    if (!db.available) return ctx.skip();
    const { roomId, oldId } = await seedRoomWithHistory();
    type Page = { items: { id: string }[]; revision: string; unchanged?: true };
    const read = (known_revision?: string) => roomConversationPersonReads.messages.read(rooms, member, {
      params: { roomId, sessionId: oldId }, query: { limit: "50", known_revision },
    }) as Promise<Page>;
    const ordinary = await read();
    expect(ordinary).not.toHaveProperty("revision");
    const { revision, ...body } = await read("");
    expect(revision).toBeTruthy();
    expect(body).toEqual(ordinary);
    expect(await read(revision)).toEqual({ items: [], task_group_ids: [], limit: 50, offset: 0, revision, unchanged: true });

    let known = revision;
    const [message] = body.items;
    for (const [what, sql, values] of [
      ["an edit", "UPDATE messages SET content='edited' WHERE id=$1", [message!.id]],
      ["a queued message", `INSERT INTO room_queued_messages (id, space_id, room_id, session_id, user_id, content, created_at, updated_at)
        VALUES (gen_random_uuid(), $1, $2, $3, $4, 'later', now(), now())`, [SPACE, roomId, oldId, member.userId]],
      ["the title", "UPDATE sessions SET title='Renamed' WHERE id=$1", [oldId]],
      ["a deletion", "DELETE FROM room_queued_messages WHERE session_id=$1", [oldId]],
    ] as const) {
      await db.pool.query(sql, [...values]);
      const next = await read(known);
      expect(next, what).not.toHaveProperty("unchanged");
      expect(next.items.length, what).toBe(body.items.length);
      expect(await read(next.revision), what).toMatchObject({ unchanged: true });
      known = next.revision;
    }
    // A revision still held is no pass: whoever lost the Room is refused like anyone outside it.
    await db.pool.query("UPDATE room_user_members SET status='removed' WHERE room_id=$1 AND user_id=$2", [roomId, member.userId]);
    await expect(read(known)).rejects.toMatchObject({ statusCode: 404 });
  });

  it("uses only the epoch probe for a warm poll and keeps hidden Room activity out of the public revision", async ctx => {
    if (!db.available) return ctx.skip();
    const { roomId, oldId } = await seedRoomWithHistory();
    await roster.inviteUser(owner, roomId, { user_id: newcomer.userId, share_history: false });
    const initial = await rooms.listConversations(newcomer, roomId, { ...page, knownRevision: "" });
    expect(initial.items.some(row => row.id === oldId)).toBe(false);
    const ownerView = await rooms.listConversations(owner, roomId, { ...page, knownRevision: initial.revision });
    expect(ownerView.revision).not.toBe(initial.revision);
    const probe = async () => {
      const logs: string[] = [];
      const restore: Array<() => void> = [];
      const acquired = (client: import("../src/db/pool.js").PoolClient) => {
        const spy = vi.spyOn(client, "query");
        restore.push(() => {
          for (const call of spy.mock.calls) logs.push(String(call[0]));
          spy.mockRestore();
        });
      };
      db.pool.on("acquire", acquired);
      try {
        return { result: await rooms.listConversations(newcomer, roomId, {...page, knownRevision: initial.revision}), logs };
      } finally {
        db.pool.off("acquire", acquired);
        for (const cleanup of restore) cleanup();
      }
    };
    const idle = await probe();
    expect(idle.result).toMatchObject({ revision: initial.revision, unchanged: true });
    expect(idle.logs.filter(sql => /^SELECT\b/i.test(sql.trimStart()))).toHaveLength(2);
    expect(idle.logs.some(sql => sql.includes("FROM public.room_conversation_list_epochs"))).toBe(true);
    expect(idle.logs.some(sql => /FROM (?:public\.)?(?:sessions|messages)\b/.test(sql))).toBe(false);

    const writer = await db.pool.connect();
    try {
      await writer.query("BEGIN");
      await writer.query("UPDATE sessions SET title='rolled back' WHERE id=$1", [oldId]);
      await writer.query("ROLLBACK");
      expect((await probe()).logs.some(sql => sql.includes("WITH visible AS MATERIALIZED"))).toBe(false);
      await writer.query("UPDATE sessions SET title='private new title' WHERE id=$1", [oldId]);
      const hidden = await probe();
      expect(hidden.result).toMatchObject({ revision: initial.revision, unchanged: true, items: [], total: initial.total });
      expect(hidden.logs.some(sql => sql.includes("WITH visible AS MATERIALIZED"))).toBe(true);
      await writer.query("UPDATE room_user_members SET status='removed' WHERE room_id=$1 AND user_id=$2", [roomId,newcomer.userId]);
      await expect(probe()).rejects.toMatchObject(notFound);
    } finally { writer.release(); }
  });

  it("invalidates a cached destination when a message edit commits after its session moves there", async ctx => {
    if (!db.available) return ctx.skip();
    const origin = await seedRoomWithHistory(), target = await seedRoomWithHistory();
    const direct = await db.pool.connect();
    try {
      await direct.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await direct.query("UPDATE messages SET created_at=created_at+interval '1 day' WHERE session_id=$1", [origin.oldId]);
      await db.pool.query("UPDATE sessions SET room_id=$2 WHERE id=$1", [origin.oldId,target.roomId]);
      const interim = await rooms.listConversations(owner, target.roomId, { ...page, knownRevision: "" });
      expect(interim.total).toBe(2);
      await direct.query("COMMIT");
      const settled = await rooms.listConversations(owner, target.roomId, { ...page, knownRevision: interim.revision });
      expect(settled.revision).not.toBe(interim.revision);
      expect(settled.items[0].id).toBe(origin.oldId);
      const firstPage = await rooms.listConversations(owner, target.roomId, {limit:1, offset:0, knownRevision:settled.revision});
      expect(firstPage.items.map(row=>row.id)).toEqual([origin.oldId]);
      expect(firstPage.revision).not.toBe(settled.revision);
      const continuation = await rooms.listConversations(owner, target.roomId, {limit:1, offset:1, knownRevision:firstPage.revision});
      expect(continuation.items.map(row=>row.id)).toEqual([target.oldId]);
      expect(continuation.revision).toBe(firstPage.revision);
    } finally {
      await direct.query("ROLLBACK");
      direct.release();
    }
  });

  it("observes a directly truncated frozen audience on warm and independent pools", async ctx => {
    if (!db.available) return ctx.skip();
    const { roomId, oldId } = await seedRoomWithHistory();
    await roster.inviteUser(owner, roomId, { user_id: newcomer.userId, share_history: false });
    const first = await rooms.listConversations(owner,roomId,{...page,knownRevision:""});
    expect(first.items.some(row=>row.id===oldId)).toBe(true);
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: testRoot });
    const other = RoomService.fromConfig(config);
    expect(await other.listConversations(owner,roomId,{...page,knownRevision:first.revision})).toMatchObject({unchanged:true});
    await db.pool.query("TRUNCATE room_conversation_audience_members");
    for (const reader of [rooms,other]) {
      const result = await reader.listConversations(owner,roomId,{...page,knownRevision:first.revision});
      expect(result.revision).not.toBe(first.revision);
      expect(result.items.some(row=>row.id===oldId)).toBe(false);
    }
  });

  it("expires a recycle-bin revision at its retention deadline without a write", async ctx => {
    if (!db.available) return ctx.skip();
    const {roomId,oldId} = await seedRoomWithHistory();
    await db.pool.query("UPDATE sessions SET status='deleted',deleted_from_status='active',deleted_at=now()-interval '30 days'+interval '1 second' WHERE id=$1",[oldId]);
    const initial = await rooms.listConversations(owner,roomId,{...page,status:"deleted",knownRevision:""});
    expect(initial.items.map(row=>row.id)).toEqual([oldId]);
    const earlier = await db.pool.connect();
    try {
      await earlier.query("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      await earlier.query("SELECT id FROM rooms WHERE id=$1",[roomId]);
      await db.pool.query("SELECT pg_sleep(GREATEST(0,extract(epoch FROM ($1::timestamptz-clock_timestamp()))))",[initial.items[0].purge_after]);
      const expired = await rooms.listConversations(owner,roomId,{...page,status:"deleted",knownRevision:initial.revision});
      expect(expired).toMatchObject({total:0,items:[]});
      expect(expired.revision).not.toBe(initial.revision);
      // This pinned transaction cannot reuse the later, now-empty snapshot.
      const past = await new PgRoomRepository(earlier).listConversations({
        space_id:SPACE,room_id:roomId,viewer_user_id:owner.userId,status:"deleted",...page,knownRevision:expired.revision,
      }, db.pool);
      expect(past.revision).toBe(initial.revision);
      expect(past.items.map(row => row.id)).toEqual([oldId]);
      expect(past.total).toBe(1);
    } finally {
      await earlier.query("ROLLBACK");
      earlier.release();
    }
  });

  it("shares history when asked, and never widens a frozen conversation later", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { roomId, oldId } = await seedRoomWithHistory();
    const first = await roster.inviteUser(owner, roomId, { user_id: newcomer.userId, share_history: false }) as { shared_conversation_id: string };
    const shared = await roster.inviteUser(owner, roomId, { user_id: later.userId, share_history: true }) as {
      status: string; share_history: boolean; shared_conversation_id: string | null;
    };
    expect(shared).toMatchObject({ status: "active", share_history: true, shared_conversation_id: null });
    const visible = await rooms.listConversations(later, roomId, page);
    // The conversation the first invitation opened is shared with them; the
    // one it froze stays frozen.
    expect(visible.items.map((item) => item.id)).toEqual([first.shared_conversation_id]);
    await expect(rooms.listMessages(later, roomId, oldId, page)).rejects.toMatchObject(notFound);
    const frozen = await db.pool.query(`SELECT count(*)::int AS n FROM room_conversation_audiences WHERE room_id = $1`, [roomId]);
    expect(frozen.rows[0].n).toBe(1);
  });

  it("keeps a frozen conversation's Runs and their notes inside its audience", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { roomId, oldId } = await seedRoomWithHistory();
    const agentId = randomUUID();
    const runId = randomUUID();
    await seedRun(db.pool, { id: runId, space: SPACE, owner: owner.userId, agent: agentId, version: randomUUID() });
    await db.pool.query(`UPDATE runs SET session_id = $2, project_id = $3 WHERE id = $1`, [runId, oldId, PROJECT]);
    await db.pool.query(
      `INSERT INTO room_agent_members (id, space_id, room_id, agent_id, role, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'member', 'active', now(), now())`,
      [randomUUID(), SPACE, roomId, agentId],
    );
    const note = async (originSessionId: string | null) => {
      const id = randomUUID();
      await db.pool.query(
        `INSERT INTO memory_entries (
           id, space_id, scope_type, memory_type, content, status, created_at, updated_at,
           visibility, confidence, importance, owner_user_id, agent_id, origin_room_id, origin_session_id, version, access_count
         ) VALUES ($1, $2, 'agent', 'note', $3, 'active', now(), now(), 'private', 1, 0.5, 'owner', $4, $5, $6, 1, 0)`,
        [id, SPACE, `note ${originSessionId ?? "legacy"}`, agentId, roomId, originSessionId],
      );
      return id;
    };
    const fromOld = await note(oldId);
    const legacy = await note(null);

    const invitation = await roster.inviteUser(owner, roomId, { user_id: newcomer.userId }) as { shared_conversation_id: string };
    const runs = new PgRunRepository(db.pool);
    expect(await runs.getVisibleRun(SPACE, owner.userId, runId)).not.toBeNull();
    expect(await runs.getVisibleRun(SPACE, newcomer.userId, runId)).toBeNull();

    // In the old conversation both notes still reach its frozen audience.
    const inOld = await listAgentMemoryForDispatch(db.pool, { spaceId: SPACE, agentId, roomId, sessionId: oldId });
    expect(inOld.map((entry) => entry.id).sort()).toEqual([fromOld, legacy].sort());
    // In the shared conversation the newcomer is listening: neither note goes.
    const inShared = await listAgentMemoryForDispatch(db.pool, {
      spaceId: SPACE, agentId, roomId, sessionId: invitation.shared_conversation_id,
    });
    expect(inShared).toEqual([]);
    // A note learned in the shared conversation reaches it.
    const fromShared = await note(invitation.shared_conversation_id);
    const afterwards = await listAgentMemoryForDispatch(db.pool, {
      spaceId: SPACE, agentId, roomId, sessionId: invitation.shared_conversation_id,
    });
    expect(afterwards.map((entry) => entry.id)).toEqual([fromShared]);
  });

  it("serializes activation behind a conversation writer holding the Room", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { roomId, oldId } = await seedRoomWithHistory();
    const writer = await db.pool.connect();
    let lateId = "";
    try {
      await writer.query("BEGIN");
      // Draft creation holds the Room the way `lockRoomForTurn` does.
      await writer.query("SELECT id FROM rooms WHERE space_id = $1 AND id = $2 FOR NO KEY UPDATE", [SPACE, roomId]);
      const pid = (await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      let settled = false;
      const activation = roster.inviteUser(owner, roomId, { user_id: newcomer.userId }).finally(() => { settled = true; });
      await waitForBlockedBy(db.pool, pid, { settled: () => settled });
      expect(settled).toBe(false);
      lateId = (await new PgSessionRepository(writer).createRoomConversation({
        space_id: SPACE, room_id: roomId, project_id: PROJECT, project_folder_id: null,
        title: "Written while the invitation waited", metadata: { execution_setup_started: true },
      })).id;
      await writer.query("COMMIT");
      await activation;
    } finally {
      writer.release();
    }
    // What committed before the membership change belongs to the old audience.
    const visible = await rooms.listConversations(newcomer, roomId, page);
    expect(visible.items.map((item) => item.id)).not.toContain(lateId);
    expect(visible.items.map((item) => item.id)).not.toContain(oldId);
    expect(visible.total).toBe(1);
  });
  it("names each conversation's audience by the rule its freeze snapshot uses", async (ctx) => {
    if (!db.available) return ctx.skip();
    const sorted = (ids: string[]) => [...ids].sort();
    // The mainline: every Project reader reads it, enrolled on its roster or not.
    const mainline = (await db.pool.query<{ id: string }>(
      `SELECT id FROM rooms WHERE space_id = $1 AND project_id = $2 AND is_mainline`, [SPACE, PROJECT],
    )).rows[0]!.id;
    const main = await new PgSessionRepository(db.pool).createRoomConversation({
      space_id: SPACE, room_id: mainline, project_id: PROJECT, project_folder_id: null,
      title: "Mainline", metadata: { execution_setup_started: true },
    });
    const readers = sorted([member.userId, newcomer.userId, later.userId]);
    const mainlineRoom = { id: mainline, project_id: PROJECT, is_mainline: true };
    expect(sorted(await roomAudience(db.pool, SPACE, mainlineRoom, main.id))).toEqual(sorted([owner.userId, ...readers]));
    const mainList = await rooms.listConversations(owner, mainline, page);
    expect(mainList.items.find((item) => item.id === main.id)?.audience).toEqual({ restricted: false, other_member_names: readers });
    const projectList = await rooms.listProjectConversations(owner, PROJECT, page);
    expect(projectList.items.find((item) => item.id === main.id)?.audience).toEqual({ restricted: false, other_member_names: readers });

    // A limited Room frozen when the newcomer joined, then the old member
    // loses the Project: no label still names them, frozen or not.
    const { roomId, oldId } = await seedRoomWithHistory();
    const { shared_conversation_id: sharedId } = await roster.inviteUser(owner, roomId, { user_id: newcomer.userId }) as { shared_conversation_id: string };
    await db.pool.query(`DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`, [PROJECT, member.userId]);
    const limitedRoom = { id: roomId, project_id: PROJECT, is_mainline: false };
    expect(await roomAudience(db.pool, SPACE, limitedRoom, oldId)).toEqual([owner.userId]);
    const limited = new Map((await rooms.listConversations(owner, roomId, page)).items.map((item) => [item.id, item.audience]));
    expect(limited.get(oldId)).toEqual({ restricted: true, other_member_names: [] });
    expect(limited.get(sharedId)).toEqual({ restricted: false, other_member_names: [newcomer.userId] });
    const overview = new Map((await rooms.listProjectConversations(owner, PROJECT, page)).items.map((item) => [item.id, item]));
    expect(overview.get(oldId)?.audience).toEqual({ restricted: true, other_member_names: [] });
    expect(overview.get(sharedId)?.room_other_member_names).toEqual([newcomer.userId]);
    expect((await new PgRoomRepository(db.pool).audienceForViewer(SPACE, roomId, owner.userId)).other_member_names).toEqual([newcomer.userId]);
    // The Rooms index counts the people it names, the viewer included: every Project reader for the
    // mainline, and not the roster member who lost the Project.
    const index = new Map((await new PgRoomRepository(db.pool).listProjectRoomSummaries({
      space_id: SPACE, user_id: owner.userId, project_id: PROJECT, limit: 50, offset: 0,
    })).items.map((item) => [item.room.id, item]));
    expect(index.get(roomId)).toMatchObject({ other_member_names: [newcomer.userId], person_count: 2 });
    const mainlineSummary = index.get(mainline)!;
    expect(mainlineSummary.person_count).toBe(mainlineSummary.other_member_names.length + 1);
  });
});
