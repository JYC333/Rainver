import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { ATTENTION_READING_RECEIPTS_HEADER, FollowedTurnSchema, RunTurnSchema, type RunTurn, type TurnStreamFrame } from "@rainver/protocol";
import { loadConfig } from "../src/config.js";
import { changeReadState, loadWorks } from "../src/modules/agentAttention/readStateService.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { runsModule } from "../src/modules/runs/routeModule.js";
import { childBranchPath } from "../src/modules/sessions/messagePath.js";
import { streamingModule } from "../src/modules/streaming/index.js";
import { seedAttentionRun } from "./support/agentAttentionSeeds.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

/**
 * What the plain read of a Run's turn lets its reader confirm
 * (`.agent/modules/agent-attention.md`, "Reading automation and result presentation").
 */
const db = useTestDatabase(import.meta.url);
const owner = randomUUID(), member = randomUUID(), space = randomUUID(), project = randomUUID();
const TEXT = "The survey is done.";
let session = "";
let app: FastifyInstance | undefined;

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  await seedSpaceOwnerProject(db.pool, { space, owner, project });
  await seedSpaceMember(db.pool, { space, user: member });
  session = randomUUID();
  await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,title,status,created_at,updated_at) VALUES($1,$2,$3,'Chat','active',now(),now())`, [session, space, owner]);
  app ??= buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_RUN_EVENT_STREAM_POLL_INTERVAL_MS: "100" }), [runsModule, streamingModule]);
});
afterEach(() => __setAuthIdentityForTests(null));
afterAll(async () => { await app?.close(); });

/** The owner's Run in their direct chat, whose finished reply is that chat's newest message. */
async function replied(input: { content?: string; metadata?: Record<string, unknown>; status?: string } = {}) {
  const run = await seedAttentionRun(db.pool, { space, owner }), message = randomUUID();
  await db.pool.query("UPDATE runs SET session_id=$2,status=$3 WHERE id=$1", [run, session, input.status ?? "succeeded"]);
  await db.pool.query(`INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
    SELECT $1,space_id,session_id,agent_id,'assistant',$3,$4::jsonb,1,'/',id,now() FROM runs WHERE id=$2`,
    [message, run, input.content ?? TEXT, JSON.stringify(input.metadata ?? {})]);
  await db.pool.query("UPDATE sessions SET head_message_id=$2 WHERE id=$1", [session, message]);
  return { run, message };
}
/** Every subject the reader's own Agent Attention holds. */
const held = async (reader: string) => (await loadWorks(db.pool, reader)).flatMap(item => item.read_states.map(state => state.subject));
async function get(reader: string, path: string, headers: Record<string, string> = {}) {
  __setAuthIdentityForTests({ spaceId: space, userId: reader });
  const response = await app!.inject({ method: "GET", url: `/api/v1/runs/${path}`, headers });
  expect(response.statusCode, response.body).toBe(200);
  return response;
}
async function turnOf(reader: string, run: string): Promise<RunTurn> {
  return RunTurnSchema.parse((await get(reader, `${run}/turn`)).json());
}
const texts = (turn: RunTurn) => turn.parts.flatMap(part => part.type === "text" ? [part.text] : []);

describe("the reading subject a turn names", () => {
  it.each([["reply", {}], ["question", { awaiting_answer: true }]])("is the exact %s it shows, as its reader's attention holds it", async (_name, metadata) => {
    const { run, message } = await replied({ metadata });
    const first = await turnOf(owner, run);
    expect(texts(first)).toEqual([TEXT]);
    expect(first.reading_subject).toEqual({ kind: "message", schema_version: 1, message_id: message, revision: expect.any(String) });
    expect(await held(owner)).toEqual([first.reading_subject]);
    const { identity } = (await loadWorks(db.pool, owner))[0]!;
    // The same message with another text, then written again by another attempt, is another version each time.
    let shown = first.reading_subject!;
    for (const change of [
      () => db.pool.query("UPDATE messages SET content='A corrected survey.' WHERE id=$1", [message]),
      () => db.pool.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,ended_at,created_at,updated_at)
        VALUES($1,$2,$3,2,'succeeded',now(),now(),now())`, [randomUUID(), space, run]),
    ]) {
      await change();
      const next = await turnOf(owner, run);
      expect(next.reading_subject).toMatchObject({ kind: "message", message_id: message });
      expect(next.reading_subject).not.toEqual(shown);
      expect(await held(owner)).toEqual([next.reading_subject]);
      // Having shown the older version confirms nothing newer.
      await expect(changeReadState(db.pool, owner, { identity, space_id: space, subject: shown, state_version: 0, action: "read" }))
        .rejects.toMatchObject({ statusCode: 409 });
      shown = next.reading_subject!;
    }
    expect(await changeReadState(db.pool, owner, { identity, space_id: space, subject: shown, state_version: 0, action: "read" })).toMatchObject({ unread: false });
  });

  it.each([
    ["another member's direct chat", member, async () => {}],
    ["an archived conversation", owner, () => db.pool.query("UPDATE sessions SET status='archived' WHERE id=$1", [session])],
    ["a branch the conversation left", owner, async () => {
      const edited = randomUUID(), branch = childBranchPath({ parentBranchPath: "/", parentIsTip: false, childMessageId: edited, parentDepth: 0 });
      await db.pool.query(`INSERT INTO messages(id,space_id,session_id,user_id,role,content,path_depth,branch_path,created_at)
        VALUES($1,$2,$3,$4,'user','Survey it again',1,$5,now())`, [edited, space, session, owner, branch]);
      await db.pool.query("UPDATE sessions SET head_message_id=$2 WHERE id=$1", [session, edited]);
    }],
    ["an internal message", owner, () => db.pool.query(`UPDATE messages SET metadata_json='{"room_display":"internal"}' WHERE session_id=$1`, [session])],
    ["a private channel", owner, () => db.pool.query(`UPDATE sessions SET metadata_json='{"private_participant":true}' WHERE id=$1`, [session])],
  ] as const)("is the Run's own result, with no trace of the message, for a reply in %s", async (place, reader, arrange) => {
    const { run, message } = await replied();
    await arrange();
    const response = await get(reader, `${run}/turn`);
    const turn = RunTurnSchema.parse(response.json());
    // The Run's reader keeps the text they were already given, and learns nothing about where it was said.
    expect(texts(turn)).toEqual([TEXT]);
    expect(response.body).not.toContain(message);
    expect(response.body).not.toContain(session);
    const attempt = (await db.pool.query<{ id: string }>("SELECT id FROM run_attempts WHERE run_id=$1", [run])).rows[0]!.id;
    expect(turn.reading_subject).toEqual({ kind: "run_result", schema_version: 1, run_id: run, attempt_id: attempt, revision: expect.stringMatching(/^succeeded:/) });
    expect(turn).not.toHaveProperty("result_version");
    // Agent Attention keeps a private channel out altogether, and a conversation the viewer reads holds nothing it does not show.
    const unshown = place === "a branch the conversation left" || place === "an internal message";
    expect(await held(reader)).toEqual(place === "a private channel" || unshown ? [] : [turn.reading_subject]);
    if (!unshown) return;
    // A Task whose work it is shows it, and holds this very subject.
    const task = randomUUID();
    await db.pool.query(`INSERT INTO tasks(id,space_id,project_id,title,status,created_by_user_id,owner_user_id,created_at,updated_at)
      VALUES($1,$2,$3,'Survey','in_progress',$4,$4,now(),now())`, [task, space, project, owner]);
    await db.pool.query("INSERT INTO task_runs(id,space_id,task_id,run_id,role,created_at) VALUES($1,$2,$3,$4,'executes',now())", [randomUUID(), space, task, run]);
    expect(await held(reader)).toEqual([turn.reading_subject]);
  });

  it.each([
    ["the server's own failure notice", { status: "failed", content: "Room task failed (runtime_failed): worker exited", metadata: { run_notice: "failed", error_code: "runtime_failed" } }],
    ["an empty reply", { content: "  \n" }],
  ])("is none for %s, which only its conversation shows", async (_name, input) => {
    const { run, message } = await replied(input);
    const turn = await turnOf(owner, run);
    expect(texts(turn).join("").trim()).toBe("");
    expect(turn.reading_subject).toBeNull();
    expect(turn).not.toHaveProperty("result_version");
    expect(await held(owner)).toEqual([expect.objectContaining({ kind: "message", message_id: message })]);
  });

  it.each(["running", "waiting_for_review"])("is none while the turn has not ended (%s)", async status => {
    const { run } = await replied({ status });
    expect((await turnOf(owner, run)).reading_subject).toBeNull();
  });

  it("is only in the plain read: the stream keeps the shape released clients check strictly", async () => {
    const { run } = await replied();
    const silent = await seedAttentionRun(db.pool, { space, owner });
    expect(await turnOf(owner, run)).toHaveProperty("reading_subject.kind", "message");
    const result = await turnOf(owner, silent);
    expect(result.reading_subject).toEqual({ kind: "run_result", schema_version: 1, run_id: silent, ...result.result_version });
    for (const id of [run, silent]) for (const receipts of [false, true]) {
      const { body } = await get(owner, `${id}/turn/stream`, receipts ? { [ATTENTION_READING_RECEIPTS_HEADER]: "1" } : {});
      expect(body).toContain("event: turn.snapshot");
      expect(body).not.toContain("reading_subject");
      expect(body.includes("result_version")).toBe(id === silent && receipts);
    }
  });
});

describe("the finished result of a Run without a reply", () => {
  /** Ends the Run's newest attempt, as `status`, with the step that says so. */
  async function end(run: string, status: string) {
    await db.pool.query("UPDATE run_attempts SET status=$2, ended_at=now() WHERE run_id=$1 AND ended_at IS NULL", [run, status]);
    await db.pool.query("UPDATE runs SET status=$2, ended_at=now() WHERE id=$1", [run, status]);
  }
  async function step(run: string, index: number, type: "started" | "completed", attempt = 1) {
    await db.pool.query(`INSERT INTO run_events(id,space_id,run_id,attempt_number,event_index,event_type,status,metadata_json,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,now())`, [randomUUID(), space, run, attempt, index, `tool_call_${type}`, type === "started" ? "running" : "succeeded",
      JSON.stringify({ call_id: `call-${index - (type === "completed" ? 1 : 0)}`, tool_name: "search" })]);
  }
  const follow = async (run: string, mark = "") => FollowedTurnSchema.parse((await get(owner, `${run}/turn?${new URLSearchParams({ held: mark })}`)).json());
  /** The turn a stream opens with, for a client that says it sends reading receipts and for one that does not. */
  async function streamed(run: string, receipts: boolean): Promise<RunTurn> {
    const { body } = await get(owner, `${run}/turn/stream`, receipts ? { [ATTENTION_READING_RECEIPTS_HEADER]: "1" } : {});
    const frame = JSON.parse(/^event: turn\.snapshot\ndata: (.*)$/m.exec(body)![1]!) as TurnStreamFrame & { type: "turn.snapshot" };
    return frame.turn;
  }
  const attemptOf = async (run: string) => (await db.pool.query<{ id: string }>("SELECT id FROM run_attempts WHERE run_id=$1 ORDER BY attempt_number DESC LIMIT 1", [run])).rows[0]!.id;

  it.each(["succeeded", "failed"])("is named the same however the turn is read, and confirms just that result (%s)", async status => {
    const run = await seedAttentionRun(db.pool, { space, owner, status: "running" });
    await end(run, status);
    const version = { attempt_id: await attemptOf(run), revision: expect.stringMatching(new RegExp(`^${status}:`)) };
    // A client released before `reading_subject` and `held` asks for nothing, and reads this.
    const plain = await turnOf(owner, run);
    expect(plain).toMatchObject({ state: status === "failed" ? "failed" : "done", result_version: version });
    const { held: _mark, parts_from, ...followed } = await follow(run);
    expect(parts_from).toBe(0);
    expect(followed).toEqual(plain);
    expect((await streamed(run, true)).result_version).toEqual(plain.result_version);
    expect(await streamed(run, false)).not.toHaveProperty("result_version");

    const { identity } = (await loadWorks(db.pool, owner))[0]!;
    // What such a client confirms with it is what the newer one does, and what this person's attention holds.
    const subject = { kind: "run_result" as const, schema_version: 1 as const, run_id: run, ...plain.result_version! };
    expect(plain.reading_subject).toEqual(subject);
    expect(await held(owner)).toEqual([subject]);
    expect(await changeReadState(db.pool, owner, { identity, space_id: space, subject, state_version: 0, action: "read" })).toMatchObject({ unread: false });
    expect((await loadWorks(db.pool, owner)).flatMap(item => item.read_states)).toEqual([expect.objectContaining({ subject, unread: false })]);

    // Run again, the turn names the new result, and what was read before confirms nothing of it.
    await db.pool.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,created_at,updated_at) VALUES($1,$2,$3,2,'running',now(),now())`, [randomUUID(), space, run]);
    await db.pool.query("UPDATE runs SET status='running', ended_at=NULL WHERE id=$1", [run]);
    for (const read of [await turnOf(owner, run), await follow(run)]) {
      expect(read).not.toHaveProperty("result_version");
      expect(read.reading_subject).toBeNull();
    }
    await end(run, status);
    const again = await turnOf(owner, run);
    expect(again.result_version).toEqual({ attempt_id: await attemptOf(run), revision: expect.any(String) });
    expect(again.result_version!.attempt_id).not.toBe(subject.attempt_id);
    await expect(changeReadState(db.pool, owner, { identity, space_id: space, subject, state_version: 1, action: "read" })).rejects.toMatchObject({ statusCode: 409 });
  });

  it("comes with the last of what a follower did not have, and not before", async () => {
    const run = await seedAttentionRun(db.pool, { space, owner, status: "running" });
    await step(run, 0, "started"); await step(run, 1, "completed"); await step(run, 2, "started");
    const opening = await follow(run);
    expect(opening).toMatchObject({ state: "working", parts_from: 0, reading_subject: null });
    expect(opening).not.toHaveProperty("result_version");
    await step(run, 3, "completed"); await step(run, 4, "started");
    const next = await follow(run, opening.held);
    expect(next).toMatchObject({ state: "working", parts_from: 1, reading_subject: null });
    expect(next).not.toHaveProperty("result_version");
    await step(run, 5, "completed"); await end(run, "succeeded");
    const last = await follow(run, next.held), whole = await turnOf(owner, run);
    expect(last).toMatchObject({ state: "done", parts_from: 2 });
    expect(last.parts).toHaveLength(1);
    expect(last.result_version).toEqual({ attempt_id: await attemptOf(run), revision: expect.stringMatching(/^succeeded:/) });
    expect(last.reading_subject).toEqual({ kind: "run_result", schema_version: 1, run_id: run, ...last.result_version });
    // Together with what the follower has, it is the whole turn that result is of.
    const shown = [...[...opening.parts.slice(0, 1), ...next.parts].slice(0, last.parts_from), ...last.parts];
    const { held: _mark, parts_from: _from, ...rest } = last;
    expect({ ...rest, parts: shown }).toEqual(whole);
  });

  it("is not named once there is a reply, which a follower is told of as the exact message", async () => {
    const { run, message } = await replied();
    const plain = await turnOf(owner, run), { held: _mark, parts_from: _from, ...followed } = await follow(run);
    expect(followed).toEqual(plain);
    expect(plain).not.toHaveProperty("result_version");
    expect(plain.reading_subject).toMatchObject({ kind: "message", message_id: message });
    // Someone who reads the Run, and not that conversation, is given no more by following it.
    const other = FollowedTurnSchema.parse((await get(member, `${run}/turn?held=`)).json());
    expect(other).not.toHaveProperty("result_version");
    expect(other.reading_subject).toMatchObject({ kind: "run_result", run_id: run });
    expect(JSON.stringify(other)).not.toContain(message);
  });
});
