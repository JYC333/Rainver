import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentAttentionPageSchema, AgentAttentionQuerySchema, AgentAttentionStreamFrameSchema, ATTENTION_CONVERSATIONS_HEADER, ATTENTION_OUTLINE_HEADER, CONVERSATION_UNREAD_STATES, ConversationStatusPageSchema, ConversationStatusSchema, namedConversations } from "@rainver/protocol";
import { streamingModule } from "../src/modules/streaming/index.js";
import { loadConfig } from "../src/config.js";
import { agentAttentionModule } from "../src/modules/agentAttention/index.js";
import { attentionBaseline, readAttentionPage, readAttentionSnapshot, readConversationStatuses, type AttentionSnapshot } from "../src/modules/agentAttention/snapshot.js";
import { changeReadState, recordViews } from "../src/modules/agentAttention/readStateService.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { seedAttentionRun, seedReplies } from "./support/agentAttentionSeeds.js";
import { conversationMarks, openConversation } from "./support/conversationReading.js";
import { seedConversationMessages, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { requireCurrentWebDist, webRoot } from "./support/webDist.js";

/**
 * The one status every conversation list shows, from real source rows
 * (`.agent/modules/agent-attention.md`, "Conversation status").
 */
const db = useTestDatabase(import.meta.url);
const user = randomUUID(), space = randomUUID(), project = randomUUID();
let session = "";
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  await seedSpaceOwnerProject(db.pool, { space, owner: user, project });
  await attentionBaseline(db.pool, user);
  session = await conversation(user);
});
afterEach(() => __setAuthIdentityForTests(null));

async function conversation(owner: string) {
  const id = randomUUID();
  await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,title,status,created_at,updated_at) VALUES($1,$2,$3,'Chat','active',now(),now())`, [id, space, owner]);
  return id;
}
async function runIn(target: string, status: string, owner = user) {
  const id = await seedAttentionRun(db.pool, { space, owner, status });
  await db.pool.query("UPDATE runs SET session_id=$2,created_at=$3 WHERE id=$1", [id, target, minutesAgo(1)]);
  return id;
}
const set = (run: string, status: string) => db.pool.query(
  "UPDATE runs SET status=$2::text,ended_at=CASE WHEN $2 IN ('succeeded','failed','cancelled') THEN clock_timestamp() END WHERE id=$1", [run, status]);
async function reply(run: string, metadata: Record<string, unknown> = {}) {
  const message = randomUUID();
  await db.pool.query(`INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
    SELECT $1,space_id,session_id,agent_id,'assistant','Reply',$3::jsonb,(SELECT count(*) FROM messages m WHERE m.session_id=runs.session_id),'/',id,clock_timestamp() FROM runs WHERE id=$2`, [message, run, JSON.stringify(metadata)]);
  await db.pool.query("UPDATE sessions SET head_message_id=$2 WHERE id=(SELECT session_id FROM runs WHERE id=$1)", [run, message]);
  return message;
}
const read = async (viewer = user, target = session) =>
  (await readConversationStatuses(db.pool, viewer, [{ space_id: space, session_id: target }])).items[0];
const status = (activity: string | null, facts: { needs_you?: boolean; unread?: boolean } = {}) =>
  ({ space_id: space, session_id: session, activity, needs_you: false, unread: false, ...facts, ...(facts.unread ? { unread_states: expect.any(Array) } : {}) });

describe("conversation status", () => {
  it("stays active from the first Agent to the last, then becomes unread, then read", async () => {
    const parent = await runIn(session, "queued");
    expect(await read()).toEqual(status("queued"));
    await set(parent, "running");
    expect(await read()).toEqual(status("executing"));
    // It delegates and waits; the child does the work.
    const child = await runIn(session, "queued");
    await db.pool.query("UPDATE runs SET parent_run_id=$2,root_run_id=$2 WHERE id=$1", [child, parent]);
    await set(parent, "waiting_for_dependency");
    expect(await read()).toEqual(status("waiting"));
    await set(child, "running");
    expect(await read()).toEqual(status("executing"));
    // The child is back and the parent has still to continue: no gap, and no early unread.
    await set(child, "succeeded");
    expect(await read()).toMatchObject({ activity: "waiting" });
    await set(parent, "running");
    expect(await read()).toMatchObject({ activity: "executing" });
    await set(parent, "cancelling");
    expect(await read()).toMatchObject({ activity: "cancelling" });
    const message = await reply(parent);
    await set(parent, "succeeded");
    const ended = await read();
    expect(ended).toMatchObject({ activity: null, needs_you: false, unread: true });
    const results = (await readAttentionSnapshot(db.pool, user)).page.items.flatMap(item => item.read_states)
      .flatMap(({ subject }) => subject.kind === "run_result" ? [{ run_id: subject.run_id, attempt_id: subject.attempt_id, revision: subject.revision }] : []);
    await recordViews(db.pool, user, { space_id: space, session_id: session, message_ids: [message], run_results: results });
    expect(await read()).toBeUndefined();
  });

  it("reports real unread while another Agent still works; hiding it is the lists' rule", async () => {
    const first = await runIn(session, "running");
    await reply(first);
    await set(first, "succeeded");
    await runIn(session, "queued");
    expect(await read()).toEqual(status("queued", { unread: true }));
  });

  it("keeps what the viewer owes apart from activity", async () => {
    const asked = await runIn(session, "running");
    await reply(asked, { awaiting_answer: true });
    await set(asked, "succeeded");
    expect(await read()).toMatchObject({ activity: null, needs_you: true });
    await runIn(session, "running");
    expect(await read()).toMatchObject({ activity: "executing", needs_you: true });
  });

  it("belongs to the conversation the work happens in, not to the Task that owns the Run", async () => {
    const run = await runIn(session, "running"), task = randomUUID();
    await db.pool.query(`INSERT INTO tasks(id,space_id,project_id,title,status,created_by_user_id,owner_user_id,created_at,updated_at)
      VALUES($1,$2,$3,'Task','in_progress',$4,$4,now(),now())`, [task, space, project, user]);
    await db.pool.query(`INSERT INTO task_runs(id,space_id,task_id,run_id,role,created_at) VALUES($1,$2,$3,$4,'executes',now())`, [randomUUID(), space, task, run]);
    expect(await read()).toEqual(status("executing"));
    const { page } = await readAttentionSnapshot(db.pool, user);
    expect(page.items).toMatchObject([{ identity: { kind: "task", source_id: task }, activity: "executing", group: "working" }]);
  });

  it("answers in one batch and says nothing about conversations the viewer may not read", async () => {
    const other = randomUUID();
    await seedSpaceMember(db.pool, { space, user: other });
    const theirs = await conversation(other);
    await runIn(theirs, "running", other);
    const idle = await conversation(user);
    await runIn(session, "running");
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    try {
      const get = (...keys: string[]) => app.inject({ method: "GET",
        url: `/api/v1/me/agent-attention/conversation-status?${keys.map(key => `conversation=${encodeURIComponent(key)}`).join("&")}` });
      const response = await get(...[session, theirs, idle, randomUUID()].map(id => `${space}:${id}`));
      expect(response.statusCode, response.body).toBe(200);
      const page = ConversationStatusPageSchema.parse(response.json());
      expect(page.items).toEqual([status("executing")]);
      expect((await get()).statusCode).toBe(422);
      expect((await get("no-separator")).statusCode).toBe(422);
      expect((await get(...Array.from({ length: 51 }, () => `${space}:${randomUUID()}`))).statusCode).toBe(422);
      await db.pool.query("UPDATE space_memberships SET status='revoked' WHERE space_id=$1 AND user_id=$2", [space, user]);
      expect((await get(`${space}:${session}`)).json().items).toEqual([]);
    } finally { await app.close(); }
  });

  /** Another member's Run in the viewer's conversation, which the viewer may not read. */
  async function hiddenRun(status: string) {
    const other = randomUUID();
    await seedSpaceMember(db.pool, { space, user: other });
    const id = await runIn(session, status, other);
    await db.pool.query("UPDATE runs SET visibility='private' WHERE id=$1", [id]);
    return id;
  }
  const hiddenPhases = ["running", "waiting_for_dependency", "waiting_for_review", "cancelling", "queued"];

  it("says only that a conversation is active for a Run the viewer cannot read, whatever that Run does", async () => {
    const hidden = await hiddenRun("queued");
    const cache = {}, baseline = await attentionBaseline(db.pool, user);
    const stream = (): Promise<AttentionSnapshot> => readAttentionSnapshot(db.pool, user, baseline, cache);
    const before = await stream();
    const active = await readConversationStatuses(db.pool, user, [{ space_id: space, session_id: session }]);
    expect(active.items).toEqual([status("active")]);
    expect(JSON.stringify([before.page, active])).not.toContain(hidden);
    for (const phase of hiddenPhases) {
      await set(hidden, phase);
      expect(await read(), phase).toEqual(status("active"));
      // Its own changes are not the viewer's to see, so they are not announced either.
      expect((await stream()).version, phase).toBe(before.version);
    }
    await set(hidden, "succeeded");
    expect((await stream()).version).not.toBe(before.version);
    const ended = await readConversationStatuses(db.pool, user, [{ space_id: space, session_id: session }]);
    expect(ended.items).toEqual([]);
    expect(Date.parse(ended.as_of)).toBeGreaterThanOrEqual(Date.parse(active.as_of));
  });

  it("never lets an unreadable Run replace the readable phase in the same conversation", async () => {
    const own = await runIn(session, "queued"), hidden = await hiddenRun("running");
    const version = async () => (await readAttentionSnapshot(db.pool, user)).version;
    for (const [phase, activity] of [["queued", "queued"], ["waiting_for_dependency", "waiting"], ["waiting_for_review", "awaiting_person"], ["running", "executing"]] as const) {
      await set(own, phase);
      const known = await version();
      for (const other of hiddenPhases) {
        await set(hidden, other);
        expect(await read(), `${phase} beside ${other}`).toMatchObject({ activity });
      }
      expect(await version(), phase).toBe(known);
    }
    // The conversation's own work says the same.
    expect((await readAttentionSnapshot(db.pool, user)).page.items).toMatchObject([{ identity: { kind: "session", source_id: session }, activity: "executing" }]);
    await reply(own);
    await set(own, "succeeded");
    expect(await read()).toEqual(status("active", { unread: true }));
    await set(hidden, "failed");
    expect(await read()).toEqual(status(null, { unread: true }));
  });

  /** Turned into a scheduled background turn, or a background child of one. */
  const schedule = (run: string) => db.pool.query("UPDATE runs SET trigger_origin='automation' WHERE id=$1", [run]);
  const childOf = (run: string, parent: string) => db.pool.query("UPDATE runs SET trigger_origin='job',parent_run_id=$2,root_run_id=$2 WHERE id=$1", [run, parent]);
  const retryOf = (run: string, previous: string) => db.pool.query(
    "UPDATE runs SET model_override_json=jsonb_build_object('chat_turn',jsonb_build_object('schema_version','chat_turn.v1','retry_of_run_id',$2::text)) WHERE id=$1", [run, previous]);
  const hide = (...runs: string[]) => db.pool.query("UPDATE runs SET visibility='private',owner_user_id=(SELECT user_id FROM space_memberships WHERE space_id=$2 AND user_id<>$3 LIMIT 1) WHERE id=ANY($1)", [runs, space, user]);
  async function ownByTask(run: string) {
    const task = randomUUID();
    await db.pool.query(`INSERT INTO tasks(id,space_id,project_id,title,status,created_by_user_id,owner_user_id,created_at,updated_at)
      VALUES($1,$2,$3,'Task','in_progress',$4,$4,now(),now())`, [task, space, project, user]);
    await db.pool.query(`INSERT INTO task_runs(id,space_id,task_id,run_id,role,created_at) VALUES($1,$2,$3,$4,'executes',now())`, [randomUUID(), space, task, run]);
    return task;
  }

  it("lets no routine background turn hide a real unread reply, until it needs the viewer or is not routine", async () => {
    const asked = await runIn(session, "running");
    await reply(asked);
    await set(asked, "succeeded");
    const scheduled = await runIn(session, "running"), child = await runIn(session, "queued");
    await schedule(scheduled);
    await childOf(child, scheduled);
    expect(await read()).toEqual(status(null, { unread: true }));
    expect((await readAttentionSnapshot(db.pool, user)).page.items).toMatchObject([
      { identity: { kind: "session", source_id: session }, activity: null, unread: true, group: "recently_finished", runs: [{ run_id: asked }] }]);
    const history = await readAttentionPage(db.pool, user, AgentAttentionQuerySchema.parse({ view: "history" }));
    expect(history.items).toMatchObject([{ activity: null }]);
    expect(history.items[0]!.runs.map(run => run.run_id).sort()).toEqual([asked, scheduled, child].sort());
    // A decision only the viewer can make brings that turn, and its phase, back.
    await db.pool.query(`UPDATE runs SET status='waiting_for_review',error_json='{"supervisor_review":true}' WHERE id=$1`, [scheduled]);
    expect(await read()).toEqual(status("awaiting_person", { needs_you: true, unread: true }));
    await db.pool.query("UPDATE runs SET status='running',error_json=NULL WHERE id=$1", [scheduled]);
    expect(await read()).toEqual(status(null, { unread: true }));
    // A merge of this conversation's changes and work a readable Task owns are not routine.
    await db.pool.query(`UPDATE runs SET contract_snapshot_json=jsonb_build_object('workspace_merge_change_set_id',$2::text) WHERE id=$1`, [scheduled, randomUUID()]);
    expect(await read()).toMatchObject({ activity: "executing" });
    await db.pool.query("UPDATE runs SET contract_snapshot_json='{}' WHERE id=$1", [scheduled]);
    expect(await read()).toMatchObject({ activity: null });
    await ownByTask(scheduled);
    expect(await read()).toMatchObject({ activity: "executing" });
  });

  it("holds no activity for a turn its retry replaced, whatever that turn still waits for", async () => {
    const old = await runIn(session, "succeeded"), retry = await runIn(session, "succeeded");
    await db.pool.query(`UPDATE runs SET model_override_json='{"chat_turn":{"schema_version":"chat_turn.v1"}}' WHERE id=$1`, [old]);
    // Its reply was never delivered.
    expect(await read()).toMatchObject({ activity: "executing" });
    const quiet = async (what: string) => {
      expect((await read())?.activity ?? null, what).toBeNull();
      expect((await readAttentionSnapshot(db.pool, user)).page.items.map(item => item.activity), what).toEqual([null]);
    };
    await db.pool.query("UPDATE runs SET model_override_json=jsonb_build_object('chat_turn',jsonb_build_object('retry_of_run_id',$2::text)) WHERE id=$1", [retry, old]);
    await quiet("undelivered reply");
    const group = randomUUID();
    await db.pool.query("UPDATE runs SET model_override_json=NULL WHERE id=$1", [old]);
    await db.pool.query(`INSERT INTO agent_run_groups(id,space_id,root_run_id,manager_user_id,title,goal,status,created_at,updated_at)
      VALUES($1,$2,$3,$4,'Group','Work','active',now(),now())`, [group, space, old, user]);
    await db.pool.query(`INSERT INTO run_delegations(id,space_id,group_id,parent_run_id,requesting_agent_id,target_agent_id,status,instruction,created_at,updated_at)
      SELECT $1,space_id,$2,id,agent_id,agent_id,'running','Work',now(),now() FROM runs WHERE id=$3`, [randomUUID(), group, old]);
    await quiet("pending delegation");
    for (const phase of ["queued", "waiting_for_dependency", "running"]) { await set(old, phase); await quiet(phase); }
    // Replaced only within one work, by a chain that is whole.
    await db.pool.query("UPDATE runs SET session_id=$2 WHERE id=$1", [retry, await conversation(user)]);
    expect(await read()).toMatchObject({ activity: "executing" });
    await db.pool.query("UPDATE runs SET session_id=$2 WHERE id=$1", [retry, session]);
    await quiet("same conversation again");
    await retryOf(old, retry);
    expect(await read()).toMatchObject({ activity: "executing" });
    // An explicit Room supersession marks the old reply instead.
    await db.pool.query("UPDATE runs SET model_override_json=NULL WHERE id=ANY($1)", [[old, retry]]);
    await reply(old, { retry_superseded: true });
    await quiet("marked");
  });

  it("applies the same two rules to Runs the viewer cannot read, and says nothing about why", async () => {
    const hidden = await hiddenRun("running");
    const silent = async (what: string) => {
      expect(await read(), what).toBeUndefined();
      expect(JSON.stringify((await readAttentionSnapshot(db.pool, user)).page), what).not.toContain(hidden);
    };
    expect(await read()).toEqual(status("active"));
    await schedule(hidden);
    await silent("scheduled");
    const { version } = await readAttentionSnapshot(db.pool, user);
    for (const phase of hiddenPhases) {
      await set(hidden, phase);
      await silent(phase);
      expect((await readAttentionSnapshot(db.pool, user)).version, phase).toBe(version);
    }
    const child = await runIn(session, "running");
    await childOf(child, hidden);
    // The viewer cannot see what started a Run they can read: nothing is assumed about it.
    expect(await read()).toEqual(status("executing"));
    await hide(child);
    await silent("background child");
    // In a Task the viewer reads it is that Task's work; in one they do not have, it is routine again.
    const task = await ownByTask(hidden);
    expect(await read()).toEqual(status("active"));
    await db.pool.query("UPDATE tasks SET deleted_at=now() WHERE id=$1", [task]);
    await silent("Task out of reach");

    const old = await runIn(session, "waiting_for_dependency"), retry = await runIn(session, "succeeded");
    await hide(old, retry);
    expect(await read()).toEqual(status("active"));
    await retryOf(retry, old);
    await silent("retried");
    const elsewhere = await conversation(user);
    await db.pool.query("UPDATE runs SET session_id=$2 WHERE id=$1", [retry, elsewhere]);
    expect(await read()).toEqual(status("active"));
    await db.pool.query("UPDATE runs SET session_id=$2 WHERE id=$1", [retry, session]);
    await retryOf(old, retry);
    expect(await read()).toEqual(status("active"));
    // A retry nobody can find proves nothing.
    await db.pool.query("UPDATE runs SET model_override_json=NULL WHERE id=$1", [retry]);
    await retryOf(old, randomUUID());
    expect(await read()).toEqual(status("active"));
  });

  /** An ended turn with a delivered, unread reply. */
  async function answered(target: string) {
    const id = await runIn(target, "running"), message = randomUUID();
    await db.pool.query(`INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
      SELECT $1,space_id,session_id,agent_id,'assistant','Reply','{}',(SELECT count(*) FROM messages WHERE session_id=$3),'/',id,clock_timestamp() FROM runs WHERE id=$2`, [message, id, target]);
    await db.pool.query("UPDATE sessions SET head_message_id=$2 WHERE id=$1", [target, message]);
    await set(id, "succeeded");
    return message;
  }
  const personal = async () => {
    const { unread_count, page } = await readAttentionSnapshot(db.pool, user);
    return { unread: unread_count, needs: page.counts.needs_you };
  };

  it("counts no conversation as unread until everything in it has ended, on any page, then all of them until read", async () => {
    // 55 older unread conversations fill the first page of 50 and more.
    const older: string[] = [];
    for (let index = 0; index < 55; index++) { const id = await conversation(user); await answered(id); older.push(id); }
    const second = await conversation(user), messages = [await answered(session), await answered(second)];
    expect(await personal()).toEqual({ unread: 57, needs: 0 });
    const parent = await runIn(session, "waiting_for_dependency"), child = await runIn(session, "running"), other = await runIn(second, "running");
    await db.pool.query("UPDATE runs SET parent_run_id=$2,root_run_id=$2 WHERE id=$1", [child, parent]);
    expect(await personal()).toEqual({ unread: 55, needs: 0 });
    // Work in a conversation on the second page counts the same.
    const far = await runIn(older[0]!, "queued");
    expect(await personal()).toEqual({ unread: 54, needs: 0 });
    await db.pool.query("DELETE FROM runs WHERE id=$1", [far]);
    // The child is back and its parent goes on: no moment in between counts.
    await set(child, "succeeded");
    expect(await personal()).toEqual({ unread: 55, needs: 0 });
    await set(parent, "running");
    expect(await personal()).toEqual({ unread: 55, needs: 0 });
    // Both stay unread, listed and grouped as they were while they run.
    const running = await readAttentionPage(db.pool, user, AgentAttentionQuerySchema.parse({ group: "working" }));
    expect(running.counts).toMatchObject({ working: 2, recently_finished: 55 });
    expect(running.items.map(item => [item.unread, item.active_session_ids])).toEqual([[true, [expect.any(String)]], [true, [expect.any(String)]]]);
    await set(parent, "succeeded"); await set(other, "succeeded");
    expect(await personal()).toEqual({ unread: 57, needs: 0 });
    for (const [index, target] of [session, second].entries()) {
      const results = (await readAttentionSnapshot(db.pool, user)).page.items.filter(item => item.identity.source_id === target).flatMap(item => item.read_states)
        .flatMap(({ subject }) => subject.kind === "run_result" ? [{ run_id: subject.run_id, attempt_id: subject.attempt_id, revision: subject.revision }] : []);
      await recordViews(db.pool, user, { space_id: space, session_id: target, message_ids: [messages[index]!], run_results: results });
      expect(await personal()).toEqual({ unread: 56 - index, needs: 0 });
    }
  });

  it("keeps what the viewer owes counted while its conversation goes on", async () => {
    const asked = await runIn(session, "running");
    await reply(asked, { awaiting_answer: true });
    await set(asked, "succeeded");
    expect(await personal()).toEqual({ unread: 1, needs: 1 });
    const other = await runIn(session, "running");
    expect(await personal()).toEqual({ unread: 0, needs: 1 });
    await set(other, "succeeded");
    expect(await personal()).toEqual({ unread: 1, needs: 1 });
  });

  it("counts a Task's reply by the conversation it was given in, whoever keeps that going", async () => {
    await answered(session);
    const { rows: [run] } = await db.pool.query<{ id: string }>("SELECT id FROM runs WHERE session_id=$1", [session]);
    const task = await ownByTask(run!.id);
    const own = async () => (await readAttentionSnapshot(db.pool, user)).page.items.find(item => item.identity.source_id === task)!;
    expect(await personal()).toEqual({ unread: 1, needs: 0 });
    // Another work of that conversation, readable or not, holds it; the Task itself stays ended. One live projection notices both.
    const cache = {}, baseline = await attentionBaseline(db.pool, user);
    const live = async () => (await readAttentionSnapshot(db.pool, user, baseline, cache)).unread_count;
    expect(await live()).toBe(1);
    const chat = await runIn(session, "running");
    expect(await live()).toBe(0);
    expect(await own()).toMatchObject({ activity: null, unread: true, unread_session_ids: [session], active_session_ids: [session] });
    await db.pool.query("DELETE FROM runs WHERE id=$1", [chat]);
    expect(await live()).toBe(1);
    const hidden = await hiddenRun("running");
    expect(await live()).toBe(0);
    await set(hidden, "succeeded");
    expect(await live()).toBe(1);
    // The Task goes on in another conversation: this one has ended and says unread, so it counts.
    const elsewhere = await runIn(await conversation(user), "running");
    await db.pool.query(`INSERT INTO task_runs(id,space_id,task_id,run_id,role,created_at) VALUES($1,$2,$3,$4,'executes',now())`, [randomUUID(), space, task, elsewhere]);
    expect(await own()).toMatchObject({ activity: "executing", active_session_ids: [] });
    expect(await read()).toEqual(status(null, { unread: true }));
    expect(await live()).toBe(1);
  });

  const page = async (query: Record<string, unknown> = {}) => readAttentionPage(db.pool, user, AgentAttentionQuerySchema.parse(query));
  const workOf = async (id: string, query: Record<string, unknown> = {}) => (await page(query)).items.find(item => item.identity.source_id === id);
  const runOf = async (message: string) => (await db.pool.query<{ run_id: string }>("SELECT run_id FROM messages WHERE id=$1", [message])).rows[0]!.run_id;

  it("lets seeing a newer background reply confirm only that reply, never the unseen one the person is told about", async () => {
    const asked = await answered(session), routine = await answered(session);
    await schedule(await runOf(routine));
    expect(await read()).toEqual(status(null, { unread: true }));
    const view = (...message_ids: string[]) => recordViews(db.pool, user, { space_id: space, session_id: session, message_ids });
    // Only the background reply was on screen.
    const first = await view(routine);
    expect(first.read_states.filter(state => state.subject.kind === "message" && state.subject.message_id === asked)).toEqual([]);
    expect(await read()).toEqual(status(null, { unread: true }));
    expect(await workOf(session)).toMatchObject({ unread: true, group: "recently_finished" });
    expect(await personal()).toEqual({ unread: 1, needs: 0 });
    // Now both are: the one still unread is written, and every reader agrees.
    const second = await view(asked, routine);
    expect(second.read_count).toBe(1);
    expect(second.read_states).toContainEqual(expect.objectContaining({ unread: false, subject: expect.objectContaining({ message_id: asked }) }));
    expect(await read()).toBeUndefined();
    expect(await personal()).toEqual({ unread: 0, needs: 0 });
    for (const view of ["current", "history"]) expect(await workOf(session, { view }), view).toMatchObject({ unread: false, group: "idle" });
  });

  it("heals a conversation whose background reply was already stored as read", async () => {
    const asked = await answered(session), routine = await answered(session), run = await runOf(routine);
    // Stored while it was ordinary work's reply; then its origin says it is routine.
    await recordViews(db.pool, user, { space_id: space, session_id: session, message_ids: [routine] });
    await schedule(run);
    const { rows: [before] } = await db.pool.query<{ count: number }>("SELECT count(*)::int FROM agent_attention_read_states");
    expect(before!.count).toBe(1);
    expect(await read()).toEqual(status(null, { unread: true }));
    expect((await recordViews(db.pool, user, { space_id: space, session_id: session, message_ids: [asked, routine] })).read_count).toBe(1);
    expect(await read()).toBeUndefined();
  });

  it("keeps routine background replies in history without calling them finished and unread, and keeps a mark the person made there", async () => {
    const routine = await answered(session);
    await schedule(await runOf(routine));
    expect(await workOf(session)).toBeUndefined();
    const history = (await workOf(session, { view: "history" }))!;
    expect(history).toMatchObject({ unread: false, group: "idle", runs: [{ status: "succeeded" }] });
    const state = history.read_states.find(entry => entry.subject.kind === "message")!;
    await changeReadState(db.pool, user, { identity: history.identity, space_id: space, subject: state.subject, state_version: state.state_version, action: "unread" });
    // Their own mark is kept where the reply is listed; the current list and its numbers still leave background work out.
    expect((await workOf(session, { view: "history" }))!.read_states).toContainEqual(expect.objectContaining({ unread: true, manual_unread: true }));
    expect(await workOf(session)).toBeUndefined();
    expect(await read()).toBeUndefined();
    expect(await personal()).toEqual({ unread: 0, needs: 0 });
    // It waits for the reply itself to be seen; reading a later one of the person's own does not take it away.
    const asked = await answered(session);
    expect((await recordViews(db.pool, user, { space_id: space, session_id: session, message_ids: [asked] })).read_count).toBe(1);
    expect((await workOf(session, { view: "history" }))!.read_states.filter(entry => entry.manual_unread)).toHaveLength(1);
    expect((await recordViews(db.pool, user, { space_id: space, session_id: session, message_ids: [routine] })).read_count).toBe(1);
    expect(await workOf(session, { view: "history" })).toMatchObject({ unread: false, group: "idle" });
  });

  it("groups a conversation by all that goes on in it, and a Task by its own Runs and the unread it can prompt", async () => {
    await answered(session);
    const own = async () => (await workOf(session))!;
    expect(await own()).toMatchObject({ activity: null, group: "recently_finished" });
    // Another Task runs here: the row spins, so it is under Working, unread kept.
    const taskRun = await runIn(session, "running"), task = await ownByTask(taskRun);
    expect(await own()).toMatchObject({ activity: "executing", unread: true, group: "working" });
    await set(taskRun, "queued");
    expect(await own()).toMatchObject({ activity: "queued", unread: true, group: "waiting" });
    // The Task's reply is there while the conversation goes on with something else: nothing of it prompts yet.
    await reply(taskRun); await set(taskRun, "succeeded");
    const chat = await runIn(session, "running");
    const listed = (await workOf(task))!;
    expect(listed).toMatchObject({ activity: null, unread: true, group: "idle" });
    expect((await page()).counts).toEqual({ needs_you: 0, recently_finished: 0, working: 1, waiting: 0, idle: 1 });
    expect(await personal()).toEqual({ unread: 0, needs: 0 });
    await set(chat, "succeeded");
    expect(await workOf(task)).toMatchObject({ unread: true, group: "recently_finished" });
    expect(await personal()).toEqual({ unread: 2, needs: 0 });
  });

  it("groups under Working for a Run the viewer cannot read, alike in all its phases", async () => {
    await answered(session);
    const hidden = await hiddenRun("queued");
    const before = await readAttentionSnapshot(db.pool, user);
    for (const phase of hiddenPhases) {
      await set(hidden, phase);
      expect(await workOf(session), phase).toMatchObject({ activity: "active", unread: true, group: "working" });
      expect((await readAttentionSnapshot(db.pool, user)).version, phase).toBe(before.version);
    }
    await set(hidden, "succeeded");
    expect(await workOf(session)).toMatchObject({ activity: null, group: "recently_finished" });
  });

  it("announces a work of somebody else's that ages out of the visible window", async () => {
    const other = randomUUID();
    await seedSpaceMember(db.pool, { space, user: other });
    const run = await runIn(await conversation(other), "succeeded", other);
    await db.pool.query("UPDATE runs SET session_id=NULL WHERE id=$1", [run]);
    const task = await ownByTask(run), baseline = await attentionBaseline(db.pool, user);
    await db.pool.query("UPDATE tasks SET created_by_user_id=$2,owner_user_id=$2,visibility='space_shared' WHERE id=$1", [task, other]);
    await db.pool.query("DELETE FROM run_attempts WHERE run_id=$1", [run]);
    const expires = new Date(Date.now() - 23 * 60 * 60_000).toISOString();
    await db.pool.query("UPDATE runs SET created_at=$2,started_at=$2,ended_at=$2 WHERE id=$1", [run, expires]);
    await db.pool.query("UPDATE tasks SET updated_at=$2 WHERE id=$1", [task, expires]);
    // The same database two hours on: only its clock moves, nothing is written. A snapshot asks it with and without a transaction.
    const ahead = (text: string) => text.replaceAll("transaction_timestamp()", "(transaction_timestamp() + interval '2 hours')");
    const later = { query: (text: string, values?: unknown[]) => db.pool.query(ahead(text), values), connect: async () => {
      const client = await db.pool.connect();
      return new Proxy(client, { get: (target, key) => {
        if (key === "query") return (text: string, values?: unknown[]) => target.query(ahead(text), values);
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      } });
    } } as unknown as typeof db.pool;
    const cache = {}, visible = async (pool = db.pool) =>
      (await readAttentionPage(pool, user, AgentAttentionQuerySchema.parse({ scope: "all_visible" }))).items.map(item => item.identity.source_id);
    const before = await readAttentionSnapshot(db.pool, user, baseline, cache);
    expect(await visible()).toEqual([task]);
    expect(before.page.items).toEqual([]);
    expect((await readAttentionSnapshot(db.pool, user, baseline, cache)).version).toBe(before.version);
    expect(await visible(later)).toEqual([]);
    expect((await readAttentionSnapshot(later, user, baseline, cache)).version).not.toBe(before.version);
  });

  it("names exactly the unread versions of a conversation, its own work's and a Task's, and only what opening it reads", async () => {
    const own = await answered(session), taskRun = await runIn(session, "running");
    const task = await ownByTask(taskRun), theirs = await reply(taskRun);
    await set(taskRun, "succeeded");
    const listed = async () => (await readAttentionSnapshot(db.pool, user)).page.items.flatMap(item => item.read_states).filter(state => state.unread);
    const bySubject = (states: readonly { subject: object }[]) => [...states].sort((a, b) => JSON.stringify(a.subject) < JSON.stringify(b.subject) ? -1 : 1);
    const both = (await read())!;
    // The very versions a reading is confirmed for, whichever work lists them.
    expect(bySubject(both.unread_states!)).toEqual(bySubject(await listed()));
    expect(both.unread_states!.flatMap(({ subject }) => subject.kind === "message" ? [subject.message_id] : []).sort()).toEqual([own, theirs].sort());
    await recordViews(db.pool, user, { space_id: space, session_id: session, message_ids: [own] });
    expect((await read())!.unread_states).toEqual([expect.objectContaining({ subject: expect.objectContaining({ message_id: theirs }), unread: true, conversation_session_id: session })]);
    // A Run read only as a summary shows nothing in the conversation: its result stays the Task's own, and opening the conversation leaves nothing.
    const other = randomUUID();
    await seedSpaceMember(db.pool, { space, user: other });
    await db.pool.query("UPDATE space_memberships SET role='member' WHERE user_id=$1", [user]);
    await db.pool.query("UPDATE runs SET owner_user_id=$2,access_level='summary' WHERE id=$1", [taskRun, other]);
    await db.pool.query("UPDATE run_attempts SET status='succeeded',ended_at=now() WHERE run_id=$1", [taskRun]);
    expect((await readAttentionSnapshot(db.pool, user)).page.items.find(item => item.identity.source_id === task)).toMatchObject({ access_level: "summary", unread: true, unread_session_ids: [] });
    expect(await read()).toBeUndefined();
  });

  describe("is unread only for what opening the conversation reads", () => {
    const marks = () => conversationMarks(db.pool, { space, session, viewer: user });
    const open = () => openConversation(db.pool, { space, session, viewer: user });
    /** Ends a Run as its executor and finalizer leave it: its attempt with it, and a chat turn completed. */
    async function end(run: string, outcome: string) {
      await db.pool.query("UPDATE run_attempts SET status=$2,ended_at=clock_timestamp() WHERE run_id=$1", [run, outcome]);
      await db.pool.query("INSERT INTO run_events(id,space_id,run_id,event_index,event_type,status,created_at) SELECT $2,space_id,id,0,'chat_completed',$3,now() FROM runs WHERE id=$1", [run, randomUUID(), outcome]);
      await set(run, outcome);
    }
    const propose = (run: string, owner: string) => db.pool.query(`INSERT INTO proposals(id,space_id,created_by_run_id,proposal_type,status,risk_level,urgency,title,payload_json,owner_user_id,visibility,created_at,updated_at)
      VALUES($1,$2,$3,'memory_create','pending','low','normal','Review change','{}',$4,'space_shared',now(),now())`, [randomUUID(), space, run, owner]);
    const managed = (managed_execution: string) => ({ policy_context_json: { managed_execution } });
    const summary = (handoff: object) => ({ chat_turn: { schema_version: "chat_turn.v1", kind: "handoff" }, handoff });
    /**
     * What goes on beside a conversation's own turns, as its producers store it: in the conversation, set off by one of
     * its turns, or neither. `holds`: the conversation says that it goes on; everything else is routine background.
     */
    const beside: Record<string, { here?: true; from?: true; origin: string; contract?: object; override?: object; holds?: true }> = {
      "tidying Project documents after a turn": { from: true, origin: "system", contract: managed("project_work_docs") },
      "tidying Project documents by hand": { origin: "manual", contract: managed("project_work_docs") },
      "a summary the person asked for": { here: true, origin: "manual", override: summary({ manual_summary: true }), holds: true },
      "an idle summary": { here: true, origin: "automation", override: summary({ manual_summary: true, idle: true }) },
      "a summary for the next session": { here: true, origin: "manual", override: { chat_turn: { kind: "handoff" }, handoff: {} }, holds: true },
      "a repair of its changes": { here: true, from: true, origin: "system", contract: { workspace_integration_id: randomUUID(), workspace_integration_attempt_id: randomUUID() }, holds: true },
      "a Run an API client starts in it": { here: true, origin: "manual", holds: true },
      "a Run an API client starts under a turn": { from: true, origin: "manual", holds: true },
      "a scheduled turn": { here: true, origin: "automation" },
      "an autonomous Run": { here: true, origin: "autonomous" },
      "a Gmail digest": { here: true, origin: "job", contract: { workflow_input_json: { gmail_digest: { delivery_id: randomUUID() } } } },
      "a PhD search": { here: true, origin: "system", contract: { workflow_input_json: { phd_search: { revision: 1 } } } },
      "an annotation": { here: true, origin: "job", contract: { ...managed("source_annotation"), source: { kind: "direct", id: `source_annotation:${space}` } } },
      "a Following check": { here: true, origin: "job", contract: { workflow_input_json: { information_briefing: { scope_key: "following:topic" } } } },
    };

    it.each(Object.entries(beside))("%s never marks it, going on or ended, and keeps no real reply back", async (_name, { here, from, origin, contract = {}, override = null, holds }) => {
      const turn = await runOf(await answered(session));
      expect(await open()).toBe(1);
      const quiet = await marks();
      expect(quiet).toEqual({ activity: null, unread: false, for_me: 0, rows: 1, notices: 1 });
      for (const [phase, activity, outcome] of [["queued", "queued", "cancelled"], ["waiting_for_dependency", "waiting", "failed"], ["running", "executing", "succeeded"]] as const) {
        const run = await seedAttentionRun(db.pool, { space, owner: user, status: phase });
        await db.pool.query("UPDATE runs SET session_id=$2,parent_run_id=$3,root_run_id=$3,trigger_origin=$4,contract_snapshot_json=$5,model_override_json=$6 WHERE id=$1",
          [run, here ? session : null, from ? turn : null, origin, contract, override]);
        expect(await marks(), phase).toEqual({ ...quiet, activity: holds ? activity : null });
        await end(run, outcome);
        expect(await marks(), outcome).toEqual(quiet);
        // Nothing it left is there to be opened either.
        expect(await open(), outcome).toBe(0);
      }
      await answered(session);
      expect(await marks()).toEqual({ ...quiet, unread: true, for_me: 1, notices: 2 });
      expect(await open()).toBe(1);
      expect(await marks()).toEqual({ ...quiet, notices: 2 });
    });

    it("another member's result it does not show, or a decision they owe, never marks it", async () => {
      const other = randomUUID();
      await seedSpaceMember(db.pool, { space, user: other });
      await db.pool.query("UPDATE space_memberships SET role='member' WHERE user_id=$1", [user]);
      await answered(session);
      const asked = await runIn(session, "running", other), summarized = await runIn(session, "running", other);
      await reply(asked);
      await db.pool.query("UPDATE runs SET access_level='summary' WHERE id=$1", [summarized]);
      for (const run of [asked, summarized]) await end(run, "succeeded");
      expect(await marks()).toMatchObject({ unread: true, for_me: 1 });
      expect(await open()).toBe(2);
      expect(await marks()).toMatchObject({ activity: null, unread: false, for_me: 0, rows: 1 });
      await propose(asked, other);
      expect((await workOf(session))!.reasons).toMatchObject([{ kind: "proposal", responsible: { kind: "user", id: other } }]);
      expect(await marks()).toMatchObject({ activity: null, unread: false, for_me: 0, rows: 1 });
      expect(await open()).toBe(0);
    });

    it("a Task has no part in the tidying its Run set off, and keeps a decision somebody else owes unread until its detail lists it", async () => {
      const other = randomUUID();
      await seedSpaceMember(db.pool, { space, user: other });
      const work = await runIn(session, "running"), task = await ownByTask(work);
      await reply(work);
      await end(work, "succeeded");
      expect(await open()).toBe(1);
      const own = async () => (await workOf(task))!;
      const done = await own();
      expect(done).toMatchObject({ activity: null, unread: false, visible_run_count: 1 });
      const tidying = await seedAttentionRun(db.pool, { space, owner: user, status: "running" });
      await db.pool.query("UPDATE runs SET parent_run_id=$2,root_run_id=$2,trigger_origin='system',contract_snapshot_json=$3 WHERE id=$1", [tidying, work, managed("project_work_docs")]);
      expect(await own()).toEqual(done);
      await end(tidying, "failed");
      expect(await own()).toEqual(done);
      // It is found by itself, in history.
      expect(await workOf(tidying)).toBeUndefined();
      expect(await workOf(tidying, { view: "history" })).toMatchObject({ identity: { kind: "run" }, unread: false });
      expect(await personal()).toEqual({ unread: 0, needs: 0 });

      await db.pool.query("UPDATE runs SET instructed_by_user_id=$2,owner_user_id=$2 WHERE id=$1", [work, other]);
      await propose(work, other);
      const waiting = await own(), state = waiting.read_states.find(entry => entry.subject.kind === "proposal")!;
      expect(waiting).toMatchObject({ unread: true, reasons: [{ kind: "proposal", responsible: { id: other } }] });
      expect(await personal()).toEqual({ unread: 1, needs: 0 });
      await changeReadState(db.pool, user, { identity: waiting.identity, space_id: space, subject: state.subject, state_version: state.state_version, action: "read" });
      expect(await own()).toMatchObject({ unread: false, reasons: waiting.reasons });
      expect(await personal()).toEqual({ unread: 0, needs: 0 });

      // Only a Task that is itself this work has it.
      expect(await workOf(await ownByTask(tidying))).toMatchObject({ unread: true, runs: [{ run_id: tidying }] });
    });

    it.each([["direct chat", "failed"], ["direct chat", "cancelled"], ["Room", "failed"], ["Room", "cancelled"]])("a turn of the person's own in a %s that %s without a reply does, and so does its retry", async (place, outcome) => {
      if (place === "Room") await db.pool.query(`UPDATE sessions SET user_id=NULL,project_id=$2::varchar,room_id=(SELECT id FROM rooms WHERE project_id=$2::varchar AND is_mainline) WHERE id=$1`, [session, project]);
      const asked = randomUUID();
      const turn = async (previous?: string) => {
        const run = await runIn(session, "running");
        await db.pool.query("UPDATE runs SET model_override_json=$2 WHERE id=$1", [run, { chat_turn: { schema_version: "chat_turn.v1", user_message_id: asked, ...(previous ? { retry_of_run_id: previous } : {}) } }]);
        return run;
      };
      const first = await turn();
      await seedConversationMessages(db.pool, { space, session, messages: [{ id: asked, role: "user", userId: user, content: "Please do this.", createdAt: minutesAgo(1),
        ...(place === "Room" ? { metadata: { run_ids: [first] } } : { runId: first }) }] });
      await end(first, outcome);
      expect(await marks()).toEqual({ activity: null, unread: true, for_me: 1, rows: 1, notices: 1 });
      expect(await open()).toBe(1);
      expect(await marks()).toEqual({ activity: null, unread: false, for_me: 0, rows: 1, notices: 1 });
      const retry = await turn(first);
      await db.pool.query(`UPDATE messages SET metadata_json=COALESCE(metadata_json,'{}')||jsonb_build_object('retry_run_ids',jsonb_build_array($2::text)) WHERE id=$1`, [asked, retry]);
      expect(await marks()).toMatchObject({ activity: "executing", unread: false, for_me: 0 });
      await end(retry, outcome);
      expect(await marks()).toMatchObject({ activity: null, unread: true, for_me: 1 });
      expect(await open()).toBe(1);
      expect(await marks()).toMatchObject({ unread: false, for_me: 0 });
    });
  });

  it("names a bounded number of unread versions", async () => {
    for (let index = 0; index < CONVERSATION_UNREAD_STATES; index++) await answered(session);
    expect((await read())!.unread_states).toHaveLength(CONVERSATION_UNREAD_STATES);
    await answered(session);
    expect(await read()).toEqual({ ...status(null, { unread: true }), unread_states: [] });
  });

  it("says in every page what a status read says of the conversations its works name, and in a frame only when asked", async () => {
    await answered(session);
    // `elsewhere` has no work of its own: only a Task speaks there. `asking` waits for the viewer.
    const elsewhere = await conversation(user), taskRun = await runIn(elsewhere, "running"), quiet = await conversation(user), asking = await conversation(user);
    const task = await ownByTask(taskRun);
    await reply(taskRun);
    await set(taskRun, "succeeded");
    await runIn(quiet, "succeeded");
    await recordViews(db.pool, user, { space_id: space, session_id: quiet, message_ids: [randomUUID()] });
    await runIn(asking, "waiting_for_review");
    const all = [session, elsewhere, quiet, asking];
    const statuses = (await readConversationStatuses(db.pool, user, all.map(session_id => ({ space_id: space, session_id })))).items;
    expect(statuses.map(entry => entry.session_id).sort()).toEqual([session, elsewhere, quiet, asking].filter(id => statuses.some(entry => entry.session_id === id)).sort());
    const byConversation = (entries: readonly { session_id: string }[] = []) => [...entries].sort((a, b) => a.session_id < b.session_id ? -1 : 1);
    for (const query of [{}, { scope: "all_visible" }, { limit: 10 }]) {
      const answer = await readAttentionPage(db.pool, user, AgentAttentionQuerySchema.parse(query));
      expect(answer.items.map(item => item.identity.source_id)).toContain(task);
      expect(byConversation(answer.conversations), JSON.stringify(query)).toEqual(byConversation(statuses));
    }
    // Only what the listed works name: the Task's page says nothing of the others.
    const [alone] = (await readAttentionPage(db.pool, user, AgentAttentionQuerySchema.parse({}))).items.filter(item => item.identity.source_id === task);
    expect(namedConversations([alone!])).toEqual([{ space_id: space, session_id: elsewhere }]);

    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    try {
      const get = async (query: string) => AgentAttentionStreamFrameSchema.parse((await app.inject({ method: "GET", url: `/api/v1/me/agent-attention/snapshot?${query}` })).json());
      const flags = "activity=1&reading_receipts=1&unread_prompt=1";
      expect(byConversation((await get(`${flags}&conversations=1`)).page!.conversations)).toEqual(byConversation(statuses));
      expect((await get(flags)).page).not.toHaveProperty("conversations");
    } finally { await app.close(); }
  });

  it("answers a client released before a page spoke of conversations in exactly the form it accepts, and otherwise alike", async () => {
    // As it was released: strict, so one field more refuses the whole answer.
    const ReleasedPage = AgentAttentionPageSchema.omit({ conversations: true, version: true, unread_count: true });
    const ReleasedStatuses = ConversationStatusPageSchema.omit({ version: true }).extend({ items: z.array(ConversationStatusSchema.omit({ unread_states: true })) });
    await answered(session);
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    try {
      const get = async (path: string, ...asks: string[]) => {
        const { as_of, ...answer } = (await app.inject({ method: "GET", url: `/api/v1/me/agent-attention${path}`, headers: Object.fromEntries(asks.map(name => [name, "1"])) })).json();
        return { as_of, answer };
      };
      for (const path of ["", "?scope=all_visible&limit=10", "?view=history"]) {
        const released = await get(path), asked = await get(path, ATTENTION_CONVERSATIONS_HEADER), outline = await get(path, ATTENTION_OUTLINE_HEADER);
        const { conversations, version, unread_count, ...rest } = AgentAttentionPageSchema.parse({ as_of: asked.as_of, ...asked.answer });
        expect(ReleasedPage.parse({ as_of: asked.as_of, ...released.answer }), path).toEqual(rest);
        // The total is that of the viewer's own current works, so only their list has it.
        expect({ version, unread_count }, path).toEqual(path ? {} : { version: (await readAttentionSnapshot(db.pool, user)).version, unread_count: 1 });
        expect(rest.items, path).toHaveLength(1);
        expect(conversations, path).toEqual([{ ...status(null, { unread: true }), unread_states: [expect.objectContaining({ unread: true })] }]);
        // An outline leaves out versions that only its conversations name, so it always has them, and nothing else that was not asked for.
        expect(outline.answer.conversations, path).toEqual(conversations);
        expect(ReleasedPage.extend({ conversations: AgentAttentionPageSchema.shape.conversations }).safeParse({ as_of: outline.as_of, ...outline.answer }).success, path).toBe(true);
        expect(ReleasedPage.safeParse({ as_of: asked.as_of, ...asked.answer }).success, path).toBe(false);
      }
      const statuses = `/conversation-status?conversation=${space}:${session}`;
      const released = await get(statuses), asked = await get(statuses, ATTENTION_CONVERSATIONS_HEADER);
      expect(ReleasedStatuses.parse({ as_of: released.as_of, ...released.answer }).items).toEqual([{ ...status(null), unread: true }]);
      expect(asked.answer).toEqual({ version: (await readAttentionSnapshot(db.pool, user)).version, items: [(await read())!] });
      expect(ReleasedStatuses.safeParse({ as_of: asked.as_of, ...asked.answer }).success).toBe(false);
      // The released form of a frame, which had its own opt-in from the start.
      const frame = AgentAttentionStreamFrameSchema.parse((await app.inject({ method: "GET", url: "/api/v1/me/agent-attention/snapshot" })).json());
      expect(ReleasedPage.safeParse(frame.page).success).toBe(true);
    } finally { await app.close(); }
  });

  it("lists a whole window as outlines in one page: what each work is, owes and does now, without its history", async () => {
    const total = 130;
    // Ended an hour ago but unread, beside a conversation with one Run at work and one just stopped, and one that waits for the viewer.
    const template = await runIn(session, "succeeded");
    await db.pool.query("UPDATE runs SET ended_at=now()-interval '1 hour' WHERE id=$1", [template]);
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,title,status,created_at,updated_at)
      SELECT 'outline-session-'||n,$1,$2,'Chat','active',now(),now() FROM generate_series(1,$3::int) n`, [space, user, total]);
    await db.pool.query(`INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,runtime_profile_id,runtime_profile_selection_source,runtime_key,
        runtime_profile_snapshot_json,owner_user_id,instructed_by_user_id,visibility,created_at,updated_at,execution_kind,ended_at,session_id,prompt)
      SELECT 'outline-run-'||n,r.space_id,r.agent_id,r.agent_version_id,r.run_type,r.trigger_origin,'succeeded',r.mode,r.runtime_profile_id,r.runtime_profile_selection_source,r.runtime_key,
        r.runtime_profile_snapshot_json,r.owner_user_id,r.instructed_by_user_id,r.visibility,now()-interval '2 hours',now(),r.execution_kind,now()-interval '1 hour','outline-session-'||n,r.prompt FROM generate_series(1,$2::int) n JOIN runs r ON r.id=$1`, [template, total]);
    await db.pool.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,ended_at,created_at,updated_at)
      SELECT gen_random_uuid()::text,space_id,id,1,'succeeded',now(),now(),now() FROM runs WHERE id LIKE 'outline-run-%'`);
    await seedReplies(db.pool, [template, ...Array.from({ length: total }, (_, index) => `outline-run-${index + 1}`)]);
    const running = await runIn(session, "running"), stopped = await runIn(session, "cancelled");
    await set(stopped, "cancelled");
    const asking = await conversation(user), asked = await runIn(asking, "waiting_for_review");
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    try {
      const url = "/api/v1/me/agent-attention?scope=all_visible&view=current&limit=100";
      const whole = AgentAttentionPageSchema.parse((await app.inject({ method: "GET", url })).json());
      expect(whole.items).toHaveLength(100);
      const outlines = AgentAttentionPageSchema.parse((await app.inject({ method: "GET", url, headers: { [ATTENTION_OUTLINE_HEADER]: "1" } })).json());
      expect(outlines.items).toHaveLength(total + 2);
      expect(outlines).toMatchObject({ next_cursor: null, counts: whole.counts });
      const outline = (id: string) => outlines.items.find(item => item.identity.source_id === id)!;
      expect(outline(session).runs.map(run => run.run_id).sort()).toEqual([running, stopped].sort());
      expect(outline(asking).runs.map(run => run.run_id)).toEqual([asked]);
      const ended = outlines.items.filter(item => ![session, asking].includes(item.identity.source_id));
      expect(ended.every(item => item.unread && !item.runs.length && !item.read_states.length && item.group === "recently_finished")).toBe(true);
      // The versions a reading needs are with the conversations, in the same page.
      const unread = new Map(outlines.conversations!.map(entry => [entry.session_id, entry.unread_states]));
      expect(ended.every(item => unread.get(item.identity.source_id)?.length === 1)).toBe(true);
      // Everything else of a work is the same as in the whole one.
      for (const item of whole.items) expect({ ...outline(item.identity.source_id), runs: [], read_states: [] }).toEqual({ ...item, runs: [], read_states: [] });
      // Only a current window has outlines.
      const history = AgentAttentionPageSchema.parse((await app.inject({ method: "GET", url: "/api/v1/me/agent-attention?view=history", headers: { [ATTENTION_OUTLINE_HEADER]: "1" } })).json());
      expect(history.items).toHaveLength(50);
      expect(history.items.some(item => item.runs.length)).toBe(true);
    } finally { await app.close(); }
  });

  it("keeps in an outline where a Task's unread reply and its question are, long after their Runs ended", async () => {
    // Direct chats without a work of their own: in one the Task has an unread reply, in one it asked, in one everything is read.
    const spoken = await conversation(user), read = await conversation(user);
    const [replied, earlier, asked, quiet] = [await runIn(spoken, "running"), await runIn(spoken, "running"), await runIn(session, "running"), await runIn(read, "running")];
    const task = await ownByTask(replied);
    for (const run of [earlier, asked, quiet]) await db.pool.query("INSERT INTO task_runs(id,space_id,task_id,run_id,role,created_at) VALUES($1,$2,$3,$4,'executes',now())", [randomUUID(), space, task, run]);
    await reply(replied);
    await reply(asked, { awaiting_answer: true });
    const seen = await reply(quiet);
    for (const run of [replied, earlier, asked, quiet]) await set(run, "succeeded");
    await recordViews(db.pool, user, { space_id: space, session_id: read, message_ids: [seen] });
    await db.pool.query("UPDATE runs SET ended_at=now()-interval '1 hour' WHERE id=ANY($1)", [[replied, earlier, asked, quiet]]);
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    try {
      const list = async () => AgentAttentionPageSchema.parse((await app.inject({ method: "GET", url: "/api/v1/me/agent-attention?scope=all_visible", headers: { [ATTENTION_OUTLINE_HEADER]: "1" } })).json()).items;
      const [outline] = await list();
      expect(outline).toMatchObject({ identity: { kind: "task", source_id: task }, group: "needs_you", unread: true });
      expect(outline!.unread_session_ids).toContain(spoken);
      expect(outline!.runs.map(run => [run.session_id, run.room_id]).sort()).toEqual([[session, null], [spoken, null]].sort());
      // Also when more of its Runs go on than one work lists, all of them before these two. Queued, each has a reason of its own as well.
      await db.pool.query(`INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,runtime_profile_id,runtime_profile_selection_source,runtime_key,
          runtime_profile_snapshot_json,owner_user_id,instructed_by_user_id,visibility,created_at,updated_at,execution_kind,prompt)
        SELECT '00000000-0000-0000-0000-'||lpad(n::text,12,'0'),r.space_id,r.agent_id,r.agent_version_id,r.run_type,r.trigger_origin,'queued',r.mode,r.runtime_profile_id,r.runtime_profile_selection_source,r.runtime_key,
          r.runtime_profile_snapshot_json,r.owner_user_id,r.instructed_by_user_id,r.visibility,now(),now(),r.execution_kind,r.prompt FROM generate_series(1,120) n JOIN runs r ON r.id=$1`, [replied]);
      await db.pool.query(`INSERT INTO task_runs(id,space_id,task_id,run_id,role,created_at) SELECT gen_random_uuid()::text,space_id,$1,id,'executes',now() FROM runs WHERE id LIKE '00000000-0000-%'`, [task]);
      for (const state of ["queued", "running"]) {
        await db.pool.query("UPDATE runs SET status=$1 WHERE id LIKE '00000000-0000-%'", [state]);
        const [busy] = await list();
        expect(busy, state).toMatchObject({ visible_run_count: 124, unread_session_ids: outline!.unread_session_ids });
        expect(busy!.runs, state).toHaveLength(100);
        expect(busy!.runs.flatMap(run => run.session_id ?? []).sort(), state).toEqual([session, spoken].sort());
      }
    } finally { await app.close(); }
  });

  it("sends the active conversations only to a client that asks, and the same count to every client", async () => {
    await answered(session);
    await runIn(session, "running");
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    try {
      const get = async (query: string) => AgentAttentionStreamFrameSchema.parse((await app.inject({ method: "GET", url: `/api/v1/me/agent-attention/snapshot?${query}` })).json());
      const asked = await get("activity=1&reading_receipts=1&unread_prompt=1"), released = await get("activity=1&reading_receipts=1");
      expect(asked.page!.items[0]).toMatchObject({ unread: true, active_session_ids: [session] });
      expect(released.page!.items[0]).not.toHaveProperty("active_session_ids");
      expect([asked.unread_count, released.unread_count]).toEqual([0, 0]);
    } finally { await app.close(); }
  });

  it("shows one answer in the built app from real rows and counts: rows, the For me number, the navigation dot and the directory levels", async () => {
    await requireCurrentWebDist();
    const { preview } = await import(pathToFileURL(join(webRoot, "node_modules/vite/dist/node/index.js")).href);
    const { chromium } = await import(pathToFileURL(join(webRoot, "node_modules/playwright-core/index.mjs")).href);
    const shots = process.env.UNREAD_E2E_SHOTS ?? "/tmp/rainver-unread-e2e";
    await mkdir(shots, { recursive: true });
    const second = await conversation(user), titles = { [session]: "Plan the literature sweep", [second]: "Review the draft" };
    for (const [id, title] of Object.entries(titles)) await db.pool.query("UPDATE sessions SET title=$2 WHERE id=$1", [id, title]);
    // Conversations of the Project's Room, so the directory counts them under the Project too.
    const inRoom = (...ids: string[]) => db.pool.query(`UPDATE sessions SET user_id=NULL,project_id=$2::varchar,room_id=(SELECT id FROM rooms WHERE project_id=$2::varchar AND is_mainline) WHERE id=ANY($1)`, [ids, project]);
    await inRoom(session, second);
    const messages = [await answered(session), await answered(second)];
    const parent = await runIn(session, "waiting_for_dependency"), child = await runIn(session, "running"), other = await runIn(second, "running");
    await db.pool.query("UPDATE runs SET parent_run_id=$2,root_run_id=$2 WHERE id=$1", [child, parent]);

    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    let server: any, browser: any;
    try {
      server = await preview({ root: webRoot, configFile: false, preview: { host: "127.0.0.1", port: 0 } });
      browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
      const base = `http://127.0.0.1:${server.httpServer.address().port}`, paged = (items: unknown[]) => ({ items, total: items.length, limit: 50, offset: 0 });
      const atlas = { id: project, space_id: space, name: "Atlas research", status: "active", current_user_can_read: true, current_user_can_write: true };
      const at = new Date().toISOString(), room = randomUUID();
      // Only the Shell around it is synthetic: every status, page and count is this server's answer.
      const shell: Record<string, unknown> = {
        "/me": { id: user, display_name: "Avery", email: "avery@example.test", default_space_id: space }, "/me/spaces": [{ id: space, name: "Team Space", type: "team", role: "owner" }],
        "/auth/browser-accounts": { accounts: [], limit: 4 }, "/me/plugins/effective": { spaces: [] }, "/projects": paged([atlas]), [`/projects/${project}`]: atlas,
        [`/projects/${project}/overview`]: { project: atlas, brief: null, attention: [] }, [`/projects/${project}/rooms`]: { ...paged([]), viewer_can_write: true }, "/sessions": paged([]),
        [`/projects/${project}/conversations`]: { ...paged(Object.entries(titles).map(([id, title]) => ({ id, room_id: room, room_title: "Room", room_is_mainline: true, room_other_member_names: [], room_agent_count: 2,
          title, created_at: at, last_message_at: at, last_message_role: "assistant", last_message_preview: "Reply", message_count: 1 }))), empty_rooms: [], list_version: "v", viewer_can_write: true },
      };
      const open = async (name: string, theme: string, width: number, path: string, selector: string) => {
        const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: "block" });
        await page.addInitScript((value: string) => localStorage.setItem("rainver:theme", value), theme);
        await page.route("**/api/v1/**", async (route: any) => {
          const url = new URL(route.request().url()), path = url.pathname.replace("/api/v1", "");
          if (path in shell) return route.fulfill({ json: shell[path] });
          if (!path.startsWith("/me/agent-attention")) return route.fulfill({ status: 404, json: { detail: "Outside this fixture" } });
          const stream = path.endsWith("/stream");
          const answer = await app.inject({ method: "GET", url: stream ? "/api/v1/me/agent-attention/snapshot?reading_receipts=1&activity=1&unread_prompt=1&conversations=1" : url.pathname + url.search, headers: Object.fromEntries([ATTENTION_CONVERSATIONS_HEADER, ATTENTION_OUTLINE_HEADER].map(name => [name, route.request().headers()[name] ?? "0"])) });
          return stream ? route.fulfill({ contentType: "text/event-stream", body: `data: ${answer.body}\n\n` })
            : route.fulfill({ status: answer.statusCode, contentType: "application/json", body: answer.body });
        });
        await page.goto(base + path);
        return { name, page, selector, counts: path === "/agent-work" };
      };
      const views = await Promise.all([open("phone", "light", 390, "/agent-work", "[data-work-row]"), open("desktop", "dark", 1280, "/agent-work", "[data-work-row]"),
        open("project", "light", 1280, `/spaces/${space}/projects/${project}/conversations`, '[data-testid^="conversation-"]')]);
      const directory = await open("directory", "dark", 1280, "/agent-work", "");
      await directory.page.getByRole("tab", { name: "All conversations" }).click();
      /** The Space and its Project say the same as the personal count of the same works. */
      const levels = async (step: string, needs: number, unread: number) => {
        await directory.page.evaluate("window.dispatchEvent(new Event('online'))");
        const said = needs || unread ? `${needs} need action · ${unread} unread` : null;
        await expect.poll(() => directory.page.getByRole("region", { name: "All conversations" }).getByRole("button", { name: /Team Space|Atlas research/ })
          .evaluateAll((nodes: any[]) => nodes.map(node => node.querySelector(".sr-only")?.textContent ?? null)), { timeout: 8000, message: `${step} directory` }).toEqual([said, said]);
        expect(await personal(), step).toEqual({ needs, unread });
        await directory.page.screenshot({ path: join(shots, `${step}-directory.png`), animations: "disabled" });
      };
      const seen = async ({ page, selector, counts }: (typeof views)[number], rows: boolean) => ({
        ...(rows ? { rows: await page.locator(selector).evaluateAll((nodes: any[], names: string[]) => names.map(name => {
          const row = nodes.find(node => node.checkVisibility() && node.textContent.includes(name));
          return !row ? "missing" : row.querySelector("[data-activity]") ? "active" : row.querySelector('[aria-label="Unread conversation"]') ? "unread" : "";
        }), Object.values(titles)) } : {}),
        dot: await page.locator('nav [role="status"].bg-destructive, aside [role="status"].bg-destructive').filter({ visible: true }).count() > 0,
        ...(counts ? { count: (await page.getByRole("tab", { name: /For me/ }).locator('[aria-hidden="true"]').allInnerTexts()).join("/") } : {}),
      });
      const everywhere = async (step: string, count: string, row?: string) => {
        await Promise.all(views.map(async view => {
          await view.page.evaluate("window.dispatchEvent(new Event('online'))");
          await expect.poll(() => seen(view, row !== undefined), { timeout: 8000, message: `${step} ${view.name}` })
            .toEqual({ ...(row !== undefined ? { rows: [row, row] } : {}), dot: count !== "", ...(view.counts ? { count } : {}) });
          await view.page.screenshot({ path: join(shots, `${step}-${view.name}.png`), animations: "disabled" });
        }));
      };
      await everywhere("1-running", "", "active");
      await levels("1-running", 0, 0);
      await set(child, "succeeded"); await set(parent, "running");
      await everywhere("2-parent-continues", "", "active");
      await set(parent, "succeeded"); await set(other, "succeeded");
      await everywhere("3-ended", "2", "unread");
      await levels("3-ended", 0, 2);
      for (const [index, target] of [session, second].entries()) {
        const results = (await readAttentionSnapshot(db.pool, user)).page.items.filter(item => item.identity.source_id === target).flatMap(item => item.read_states)
          .flatMap(({ subject }) => subject.kind === "run_result" ? [{ run_id: subject.run_id, attempt_id: subject.attempt_id, revision: subject.revision }] : []);
        await recordViews(db.pool, user, { space_id: space, session_id: target, message_ids: [messages[index]!], run_results: results });
      }
      await everywhere("4-read", "", "");
      await levels("4-read", 0, 0);
      // What the viewer owes lights the dot by itself, while its conversation goes on.
      const asking = await conversation(user), asked = await runIn(asking, "running"), question = randomUUID();
      await db.pool.query(`INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
        SELECT $1,space_id,session_id,agent_id,'assistant','Which one?','{"awaiting_answer":true}',0,'/',id,clock_timestamp() FROM runs WHERE id=$2`, [question, asked]);
      await db.pool.query("UPDATE sessions SET head_message_id=$2 WHERE id=$1", [asking, question]);
      await inRoom(asking);
      await set(asked, "succeeded");
      const busy = await runIn(asking, "running");
      await everywhere("5-needs-action", "1", "");
      await levels("5-needs-action", 1, 0);
      // Once it ends the same work is owed and unread: both, at every level.
      await db.pool.query("DELETE FROM runs WHERE id=$1", [busy]);
      await everywhere("5-ended", "1/1");
      await levels("5-ended", 1, 1);
      // More unread than one page of 50, one of them active wherever it is listed.
      const older: string[] = [];
      for (let index = 0; index < 55; index++) { const id = await conversation(user); await answered(id); older.push(id); }
      await inRoom(...older);
      await runIn(older[0]!, "queued");
      await everywhere("6-pages", "1/55");
      await levels("6-pages", 1, 55);
    } finally { await browser?.close(); if (server) await new Promise(resolve => server.httpServer.close(resolve)); await app.close(); }
  }, 90_000);

  it("reaches a connected browser within one stream pause: readable phases, and only the start and end of the others", async () => {
    const own = await runIn(session, "queued");
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule, streamingModule]);
    const controller = new AbortController();
    try {
      const url = await app.listen({ host: "127.0.0.1", port: 0 });
      const response = await fetch(`${url}/api/v1/me/agent-attention/stream`, { signal: controller.signal });
      const decoder = new TextDecoder(), reader = response.body!.getReader();
      let pending = "";
      const next = async () => {
        while (!pending.includes("\n\n")) pending += decoder.decode((await reader.read()).value, { stream: true });
        const end = pending.indexOf("\n\n"), raw = pending.slice(0, end);
        pending = pending.slice(end + 2);
        return AgentAttentionStreamFrameSchema.parse(JSON.parse(raw.split("data: ")[1]!));
      };
      let version = (await next()).version;
      /** A status read names the state it was read in as the frame does that announced it. */
      const answer = async () => {
        const page = ConversationStatusPageSchema.parse(await (await fetch(`${url}/api/v1/me/agent-attention/conversation-status?conversation=${space}:${session}`, { headers: { [ATTENTION_CONVERSATIONS_HEADER]: "1" } })).json());
        expect(page.version).toBe(version);
        return page.items;
      };
      // The very next frame announces it, so the delay is one ATTENTION_POLL_MS pause plus the reads.
      const announced = async (items: unknown[]) => {
        const frame = await next();
        expect(frame).toMatchObject({ type: "attention.invalidation", notices: [] });
        expect(frame.version).not.toBe(version);
        version = frame.version;
        expect(await answer()).toEqual(items);
      };
      const silent = async (items: unknown[]) => {
        expect((await next()).version).toBe(version);
        expect(await answer()).toEqual(items);
      };
      await set(own, "running");
      await announced([status("executing")]);
      const hidden = await hiddenRun("queued");
      await silent([status("executing")]);
      await db.pool.query("DELETE FROM runs WHERE id=$1", [own]);
      await announced([status("active")]);
      await set(hidden, "waiting_for_review");
      await silent([status("active")]);
      await set(hidden, "succeeded");
      await announced([]);
    } finally { controller.abort(); await app.close(); }
  }, 30_000);
});
