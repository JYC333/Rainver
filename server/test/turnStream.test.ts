import { recordDroppedSessionConfig, recordRuntimeReportedModel } from "../src/modules/runs/remoteProviderBinding.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildModuleServer } from "./support/moduleServer.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedRun } from "./support/domainSeeds.js";
import { liveTexts, openTurnStream, receivedTurns, TURN_STREAM_CLIENTS } from "./support/turnStreamClient.js";
import { streamingModule } from "../src/modules/streaming/index.js";
import { TurnEventCursor } from "../src/modules/runs/turnReadModel.js";
import { runsModule } from "../src/modules/runs/routeModule.js";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { publishChatTextDelta } from "../src/modules/streaming/conversationDeltaBus.js";
import { sharedHostConnectionRegistry } from "../src/modules/hosts/connectionRegistry.js";
import { createThreadEventNormalizer } from "../src/modules/hosts/threadEventNormalization.js";
import { PgHostThreadEventRepository } from "../src/modules/hosts/threadEventRepository.js";
import type { RunTurn, TurnStreamFrame } from "@rainver/protocol";

const db = useTestDatabase(import.meta.filename, { max: 8 });

/**
 * Let the stream's poll run, at the interval this suite configures.
 *
 * Kept deliberately small and few: a test that needs several poll ticks to
 * line up is a test that races the suite's own load. The frame-ordering rules
 * are asserted in `turnStreamFrames.test.ts`, which drives the same emission
 * logic without a socket.
 */
function tick(times = 1): Promise<void> {
  return new Promise((done) => { setTimeout(done, 60 * times); });
}

const SPACE = "space-1";
const USER = "user-1";
let app: FastifyInstance | undefined;

beforeEach(async () => {
  if (!db.available || !db.pool) return;
  await resetTables(
    db.pool,
    ["run_events", "host_thread_events", "host_threads", "artifacts", "runs", "agent_versions", "agents",
     "messages", "sessions", "space_memberships", "users", "spaces"],
    { cascade: true },
  );
  await db.pool.query(`INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'M','personal',now(),now())`, [SPACE]);
  await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at, email, registration_source) VALUES ($1,'u','active',now(),now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system'), ('user-2','u2','active',now(),now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [USER]);
  await db.pool.query(
    `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
     VALUES (gen_random_uuid()::text,$1,$2,'owner','active',now(),now()),
            (gen_random_uuid()::text,$1,'user-2','member','active',now(),now())`,
    [SPACE, USER]);
  __setAuthIdentityForTests({ spaceId: SPACE, userId: USER });
  app = await buildModuleServer(
    // The stream polls; the floor the config allows keeps this test driven by
    // the poll rather than by waiting on the wall clock.
    loadConfig({
      SERVER_DATABASE_URL: db.connectionUri,
      SERVER_RUN_EVENT_STREAM_POLL_INTERVAL_MS: "100",
    }),
    [runsModule, streamingModule],
  );
});

afterEach(async () => {
  __setAuthIdentityForTests(null);
  await app?.close();
  app = undefined;
});

async function seedManagedRun(runId: string): Promise<void> {
  await seedRun(db.pool!, { id: runId, space: SPACE, owner: USER, agent: `agent-${runId}`, version: `version-${runId}` });
}

async function appendRunEvent(runId: string, index: number, type: string, extra: Record<string, unknown> = {}): Promise<void> {
  await db.pool!.query(
    `INSERT INTO run_events (id, space_id, run_id, event_index, event_type, status, summary, metadata_json, created_at)
     VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, $7::jsonb, now())`,
    [SPACE, runId, index, type, (extra.status as string) ?? "succeeded",
      (extra.summary as string) ?? null, JSON.stringify(extra.metadata ?? {})],
  );
}

describe("run turn", () => {
  it("includes the tail of long logs, reads only the append and resets for a newer attempt", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    const id = "long-run";
    await seedManagedRun(id);
    await db.pool.query(`INSERT INTO run_events(id,space_id,run_id,event_index,event_type,status,summary,metadata_json,created_at)
      SELECT gen_random_uuid(),$1,$2,i,'warning','succeeded',i::text,'{}',now()
      FROM generate_series(0,2010) i`, [SPACE,id]);
    const response = await app.inject({ method: "GET", url: `/api/v1/runs/${id}/turn` });
    expect(response.json()).toMatchObject({ cursor: 2010 });
    expect(response.json().parts.at(-1)).toMatchObject({ text: "2010" });
    const reader = new TurnEventCursor(137);
    const first = (await reader.read(db.pool, SPACE, id, null)).snapshot();
    const queries = vi.spyOn(db.pool, "query");
    try {
      const idle = (await reader.read(db.pool, SPACE, id, null)).snapshot();
      expect(idle.parts.at(-1)).toBe(first.parts.at(-1));
      expect(queries).toHaveBeenCalledTimes(1);
    } finally { queries.mockRestore(); }
    await appendRunEvent(id, 2011, "warning", { summary: "tail" });
    const next = (await reader.read(db.pool, SPACE, id, null)).snapshot();
    expect(next.parts[0]).toBe(first.parts[0]);
    expect(next.parts.at(-1)).toMatchObject({ text: "tail" });
    await db.pool.query(`INSERT INTO run_events(id,space_id,run_id,event_index,event_type,status,summary,attempt_number,metadata_json,created_at)
      VALUES(gen_random_uuid(),$1,$2,2012,'warning','succeeded','retry',2,'{}',now())`, [SPACE,id]);
    const retry = (await reader.read(db.pool, SPACE, id, null)).snapshot();
    expect(retry.parts).toHaveLength(1);
    expect(retry.parts[0]).toMatchObject({ text: "retry" });
  });

  it("closes a working Run's live stream when the server shuts down", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("run-shutdown");
    await db.pool.query("UPDATE runs SET status='running' WHERE id='run-shutdown'");
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${url}/api/v1/runs/run-shutdown/turn/stream`, { signal: AbortSignal.timeout(10_000) });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const [body] = await Promise.all([response.text(), app.close()]);
    expect(body).toContain("event: turn.snapshot");
  });

  it("exposes requested and runtime-reported model independently, and clears stale attempt observations", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("model-run");
    await db.pool.query(`UPDATE runs SET status = 'queued', model_override_json = $2::jsonb WHERE id = $1`, ["model-run", JSON.stringify({
      acp_session_config: [{ id: "model", type: "select", category: "model", value: "ops" }],
    })]);
    const read = async () => (await app!.inject({ method: "GET", url: "/api/v1/runs/model-run/turn" })).json();
    expect((await read()).model_selection).toEqual({ requested: "ops", reported: null, status: "pending" });
    await db.pool.query("UPDATE runs SET status = 'running' WHERE id = 'model-run'");
    await recordRuntimeReportedModel(db.pool, "model-run", SPACE, "claude-ops-test");
    expect((await read()).model_selection).toEqual({ requested: "ops", reported: "claude-ops-test", status: "reported" });
    const detail = await app.inject({ method: "GET", url: "/api/v1/runs/model-run" });
    expect(detail.json().model_selection.reported).toBe("claude-ops-test");
    await recordRuntimeReportedModel(db.pool, "model-run", "other-space", "wrong-model");
    expect((await read()).model_selection.reported).toBe("claude-ops-test");
    await db.pool.query("UPDATE runs SET status = 'queued' WHERE id = 'model-run'");
    expect((await read()).model_selection).toEqual({ requested: "ops", reported: null, status: "pending" });
    await recordRuntimeReportedModel(db.pool, "model-run", SPACE);
    await db.pool.query("UPDATE runs SET status = 'running' WHERE id = 'model-run'");
    expect((await read()).model_selection.status).toBe("pending");
    await recordRuntimeReportedModel(db.pool, "model-run", SPACE, null);
    expect((await read()).model_selection).toEqual({ requested: "ops", reported: null, status: "unknown" });
  });

  it("shows a saved option the live session dropped on the turn, keeping the server's own drops", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("dropped-run");
    await db.pool.query(`UPDATE runs SET status = 'running', model_override_json = $2::jsonb WHERE id = $1`, ["dropped-run", JSON.stringify({
      chat_turn: { message_id: "m-1" },
      acp_session_config_source: "saved",
      acp_session_config_dropped: [{ id: "mode", category: "mode", value: "plan", reason: "option_unavailable" }],
    })]);
    await recordDroppedSessionConfig(db.pool, "dropped-run", SPACE, [
      { id: "model", category: "model", value: "retired-model", reason: "value_unavailable" },
    ]);
    await recordDroppedSessionConfig(db.pool, "dropped-run", "other-space", [
      { id: "effort", category: null, value: "high", reason: "not_applied" },
    ]);
    const turn = (await app.inject({ method: "GET", url: "/api/v1/runs/dropped-run/turn" })).json();
    expect(turn.model_selection.dropped).toEqual([
      { id: "mode", category: "mode", value: "plan", reason: "option_unavailable" },
      { id: "model", category: "model", value: "retired-model", reason: "value_unavailable" },
    ]);
    const stored = await db.pool.query<{ chat_turn: unknown }>(
      "SELECT model_override_json->'chat_turn' AS chat_turn FROM runs WHERE id = 'dropped-run'",
    );
    expect(stored.rows[0]!.chat_turn).toEqual({ message_id: "m-1" });
  });

  it("serves a managed Run's turn as parts, with the reply as its prose", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("run-1");
    await appendRunEvent("run-1", 0, "tool_call_started", { status: "running", metadata: { call_id: "c1", tool_name: "search" } });
    await appendRunEvent("run-1", 1, "tool_call_completed", { metadata: { call_id: "c1", tool_name: "search" } });
    await db.pool!.query(
      `INSERT INTO sessions (id,space_id,user_id,status,created_at,updated_at) VALUES ('sess',$1,$2,'active',now(),now())`, [SPACE, USER]);
    await db.pool!.query(
      `INSERT INTO messages (id,space_id,session_id,user_id,role,content,run_id,path_depth,branch_path,created_at)
       VALUES ('m1',$1,'sess',$2,'assistant','Found three.','run-1',0,'/',now())`, [SPACE, USER]);
    await db.pool!.query("UPDATE sessions SET head_message_id='m1' WHERE id='sess'");
    await db.pool!.query("UPDATE runs SET status='succeeded' WHERE id='run-1'");

    const response = await app.inject({ method: "GET", url: "/api/v1/runs/run-1/turn" });
    expect(response.statusCode).toBe(200);
    const turn = response.json() as RunTurn;
    expect(turn.state).toBe("done");
    expect(turn.source).toBe("run_events");
    expect(turn.parts.map((part) => part.type)).toEqual(["tool_call", "text"]);
    // The managed backend reports no tool input or output; the part says so
    // rather than inventing them.
    expect(turn.parts[0]).toMatchObject({ name: "search", status: "succeeded", input: null, output: null });
    expect(turn.parts[1]).toMatchObject({ type: "text", text: "Found three." });
  });

  it("gives a reader without a stream the live text, and only the parts it does not have", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("run-followed");
    await db.pool.query("UPDATE runs SET status='running', visibility='private' WHERE id='run-followed'");
    for (const index of [0, 1]) await appendRunEvent("run-followed", index, "warning", { summary: `step ${index}` });
    const read = async (query = "") => (await app!.inject({ method: "GET", url: `/api/v1/runs/run-followed/turn${query}` })).json();
    publishChatTextDelta("run-followed", "Reading ");
    publishChatTextDelta("run-followed", "the file");
    const opening = await read("?held=");
    expect(opening).toMatchObject({ state: "working", parts_from: 0, parts: [{ text: "step 0" }, { text: "step 1" }, { type: "text", text: "Reading the file", streamed: true }] });
    // Everyone else reads what is recorded.
    expect((await read()).parts).toHaveLength(2);
    publishChatTextDelta("run-followed", " now");
    expect(await read(`?held=${encodeURIComponent(opening.held)}`)).toMatchObject({ parts_from: 2, parts: [{ text: "Reading the file now" }] });
    // Access is judged on every read, whatever the reader has.
    __setAuthIdentityForTests({ spaceId: SPACE, userId: "user-2" });
    expect((await app.inject({ method: "GET", url: `/api/v1/runs/run-followed/turn?held=${encodeURIComponent(opening.held)}` })).statusCode).toBe(404);
  });

  it("updates an earlier failed Gmail page after a separate successful read of the same request", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("read-retry");
    await db.pool.query(`INSERT INTO host_threads (id, workspace_mode, runtime_key, runtime_installation, agent_id,
        container_kind, container_user_id, retired_vendor_session_ids, status, created_by_user_id, created_at, updated_at)
      VALUES ('read-thread','managed','claude_code','own','agent-read-retry','direct',$1,'[]','active',$1,now(),now())`, [USER]);
    await db.pool.query(`UPDATE runs SET status='running', host_task_thread_id='read-thread' WHERE id='read-retry'`);
    await db.pool.query(`INSERT INTO run_attempts(id, space_id, run_id, attempt_number, status, launch_id, created_at, updated_at)
      VALUES(gen_random_uuid()::varchar,$1,'read-retry',1,'running','read-launch',now(),now())`, [SPACE]);
    const normalizer = createThreadEventNormalizer();
    const repository = new PgHostThreadEventRepository(db.pool);
    const read = (toolCallId: string, page: string, status: string) => [
      { sessionUpdate: "tool_call", toolCallId, kind: "execute", status: "pending",
        rawInput: { command: `"$RAINVER_CLI" call source.gmail.mail.read '{"page_token":"${page}"}'` } },
      { sessionUpdate: "tool_call_update", toolCallId, status, rawOutput: { body: "private-mail-body" } },
    ].flatMap(update => normalizer.pushAcpProtocolEvent({ method: "session/update", params: { sessionId: "s", update } }));
    const cursor = new TurnEventCursor(2);
    const url = "/api/v1/runs/read-retry/turn";
    const append = (...calls: ReturnType<typeof read>[]) => repository.append("read-thread", "read-retry", calls.flat(), 1);
    await append(read("original", "private-page", "failed"), read("other-page", "different-page", "completed"));
    const before = (await cursor.read(db.pool, SPACE, "read-retry", "read-thread")).snapshot();
    expect(before.parts[0]).toMatchObject({ call_id: "original", status: "failed" });
    expect(before.parts[0]).not.toHaveProperty("recovered");
    await append(read("retry", "private-page", "completed"));
    const after = (await cursor.read(db.pool, SPACE, "read-retry", "read-thread")).snapshot();
    expect(after.parts[0]).toMatchObject({ call_id: "original", status: "failed", recovered: true });
    expect(before.parts[0]).not.toHaveProperty("recovered");
    const response = await app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(200);
    expect(response.json().parts).toEqual(after.parts);
    expect(response.body).not.toMatch(/private-page|different-page|private-mail-body|retry_resolves/);
  });

  it("reads a retried Run from its latest attempt, so the earlier attempt's unfinished work is not shown running", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("run-retry");
    await db.pool!.query(
      `INSERT INTO host_threads (id, workspace_mode, runtime_key, runtime_installation,
                                 agent_id, container_kind, container_user_id,
                                 retired_vendor_session_ids, status, created_by_user_id, created_at, updated_at)
       VALUES ('thread-retry', 'managed', 'claude_code', 'own', $1, 'direct', $2,
               '[]'::jsonb, 'active', $2, now(), now())`,
      ["agent-run-retry", USER]);
    await db.pool!.query(`UPDATE runs SET status='running', host_task_thread_id='thread-retry' WHERE id='run-retry'`);
    const hostEvent = (index: number, attempt: number, type: string, fields: Record<string, string | null>) => db.pool!.query(
      `INSERT INTO host_thread_events (id, host_task_thread_id, run_id, attempt_number, event_index, event_type, tool_call_id, tool_name, text, status, created_at)
       VALUES (gen_random_uuid()::text, 'thread-retry', 'run-retry', $1, $2, $3, $4, $5, $6, $7, now())`,
      [attempt, index, type, fields.tool_call_id ?? null, fields.tool_name ?? null, fields.text ?? null, fields.status ?? null]);
    // Attempt 1 started a tool call and died before it finished.
    await hostEvent(0, 1, "tool_activity_started", { tool_call_id: "old-call", tool_name: "shell", status: "pending" });
    await hostEvent(1, 1, "diagnostic", { text: "worker lost" });
    // Attempt 2 is the one running now.
    await hostEvent(2, 2, "assistant_text", { text: "Starting over." });

    const turn = (await app.inject({ method: "GET", url: "/api/v1/runs/run-retry/turn" })).json() as RunTurn;
    expect(turn.state).toBe("working");
    expect(turn.parts.map((part) => part.type)).toEqual(["text"]);
    expect(JSON.stringify(turn.parts)).not.toContain("old-call");

    await db.pool.query(`INSERT INTO host_thread_events(id,host_task_thread_id,run_id,attempt_number,event_index,
      event_type,tool_call_id,tool_result_summary,status,created_at)
      SELECT gen_random_uuid(),'thread-retry','run-retry',2,i,'tool_activity_finished','progress',i::text,'in_progress',now()
      FROM generate_series(3,2055) i`);
    await hostEvent(2056, 2, "assistant_text", { text: "After progress." });
    const replay = (await new TurnEventCursor(64).read(db.pool, SPACE, "run-retry", "thread-retry")).snapshot();
    expect(replay.cursor).toBe(2056);
    expect(replay.parts).toMatchObject([
      { type: "text", text: "Starting over." }, { type: "tool_call", output: "2055" },
      { type: "text", text: "After progress." },
    ]);
  });

  it("refuses a Run the viewer cannot see", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("run-2");
    // Owned by user-1 and private, so user-2 — a Space member — still cannot
    // read it. The turn route must not be a way around that.
    await db.pool!.query("UPDATE runs SET visibility='private' WHERE id='run-2'");
    __setAuthIdentityForTests({ spaceId: SPACE, userId: "user-2" });
    const response = await app.inject({ method: "GET", url: "/api/v1/runs/run-2/turn" });
    expect(response.statusCode).toBe(404);
  });

  /**
   * This stream hijacks the reply and writes its header block straight to the
   * socket, so nothing Fastify adds afterwards reaches it — including the
   * `onSend` hook that marks every API response `no-store`. Do not send
   * `no-cache`. That forbids reuse without revalidation and still permits a
   * shared cache to store the body. The body is live
   * conversation turns.
   *
   * `no-transform` matters only on a stream: an intermediary that re-buffers
   * the response holds every event until it ends.
   */
  it("tells caches not to keep a conversation stream", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("run-headers");
    await db.pool!.query("UPDATE runs SET status='succeeded' WHERE id='run-headers'");

    const response = await app.inject({ method: "GET", url: "/api/v1/runs/run-headers/turn/stream" });

    expect(response.headers["cache-control"]).toBe("no-store, no-cache, must-revalidate, private, no-transform");
    expect(response.headers["content-type"]).toContain("text/event-stream");
    expect(response.headers["cache-control"]).toContain("no-transform");
    // The header set is shared. Do not write it by hand per stream: the
    // server marker then goes missing from some of them.
    expect(response.headers["x-request-id"]).toBeTruthy();
    expect(response.headers["x-rainver-server"]).toBeTruthy();
    expect(response.headers["x-accel-buffering"]).toBe("no");
  });

  it("keeps a quiet running turn connected without inventing progress events", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("run-quiet-stream");
    await db.pool.query("UPDATE runs SET status='running' WHERE id='run-quiet-stream'");
    const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();
    try {
      const response = await fetch(`${baseUrl}/api/v1/runs/run-quiet-stream/turn/stream`, { signal: controller.signal });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let body = "";
      // Wait for two real poll cycles with no new output or state changes.
      // This proves keepalive bytes reach the client while the Run is quiet,
      // rather than merely arriving alongside its final state.
      while ((body.match(/: keepalive\n\n/g) ?? []).length < 2) {
        const chunk = await reader.read();
        expect(chunk.done).toBe(false);
        body += decoder.decode(chunk.value, { stream: true });
      }
      expect(body.match(/event: /g)).toHaveLength(1);
      expect(body).toContain('"state":"working"');
      expect(body).toContain('"cursor":0');

      await db.pool.query("UPDATE runs SET status='succeeded' WHERE id='run-quiet-stream'");
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        body += decoder.decode(chunk.value, { stream: true });
      }
      expect(body).not.toMatch(/event: turn.part_(?:appended|updated)/);
      expect(body).toContain('"state":"done"');
    } finally {
      controller.abort();
    }
  });

  it("streams a snapshot, then a frame per change, and stops when the turn ends", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("run-4");
    await appendRunEvent("run-4", 0, "tool_call_started", { status: "running", metadata: { call_id: "c", tool_name: "grep" } });
    await db.pool!.query("UPDATE runs SET status='running' WHERE id='run-4'");
    await db.pool!.query(
      `INSERT INTO sessions (id,space_id,user_id,status,created_at,updated_at) VALUES ('sess4',$1,$2,'active',now(),now())`, [SPACE, USER]);

    // Over a connection: an injected response never drains, so after a reply this long it would take nothing more.
    const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const streaming = fetch(`${baseUrl}/api/v1/runs/run-4/turn/stream`).then((response) => response.text());
    await tick();

    // Prose arrives on the delta bus while the projection is still growing —
    // a second tool call lands after it. The streamed text must move aside
    // rather than fight the appended part for one index.
    publishChatTextDelta("run-4", "Found it.");
    await recordRuntimeReportedModel(db.pool, "run-4", SPACE, "live-model");
    await appendRunEvent("run-4", 1, "tool_call_started", { status: "running", metadata: { call_id: "d", tool_name: "read" } });
    await tick(3);
    await appendRunEvent("run-4", 2, "tool_call_completed", { metadata: { call_id: "c", tool_name: "grep" } });

    // The reply, then the terminal event that follows it.
    const replyText = "界".repeat(100_000);
    await db.pool!.query(
      `INSERT INTO messages (id,space_id,session_id,user_id,role,content,run_id,path_depth,branch_path,created_at)
       VALUES ('m4',$1,'sess4',$2,'assistant',$3,'run-4',0,'/',now())`, [SPACE, USER, replyText]);
    await db.pool!.query("UPDATE sessions SET head_message_id='m4' WHERE id='sess4'");
    await appendRunEvent("run-4", 3, "chat_completed", { status: "succeeded" });
    await db.pool!.query("UPDATE runs SET status='succeeded' WHERE id='run-4'");

    const body = await streaming;
    const frames = body
      .split(/\n\n/)
      .filter((frame) => frame.includes("data:"))
      .map((frame) => JSON.parse(frame.split("data:")[1]!.trim()) as TurnStreamFrame);

    expect(frames.some((frame) => frame.type === "turn.snapshot")).toBe(true);
    expect(frames.some((frame) => frame.type === "turn.model_changed" && frame.model_selection.reported === "live-model")).toBe(true);

    // Replay the frames the way the client does. No part may ever be
    // overwritten by one of a different type: that is the index collision.
    const parts: Record<number, string> = {};
    for (const frame of frames) {
      if (frame.type === "turn.snapshot") {
        frame.turn.parts.forEach((part) => { parts[part.index] = part.type; });
      } else if (frame.type === "turn.part_appended" || frame.type === "turn.part_updated") {
        // The live text is kept out of the projection's index space on
        // purpose; everything else must stay put.
        if (frame.part.type === "text" && frame.part.streamed) continue;
        const held = parts[frame.part.index];
        expect(held === undefined || held === frame.part.type).toBe(true);
        parts[frame.part.index] = frame.part.type;
      }
    }

    // The tool that finished did so on the part it started as.
    expect(frames.some((frame) =>
      frame.type === "turn.part_updated" && frame.part.type === "tool_call"
      && frame.part.status === "succeeded")).toBe(true);
    // The managed Run's prose reached the client even though no log holds it.
    expect(frames.some((frame) =>
      (frame.type === "turn.part_updated" || frame.type === "turn.part_appended")
      && frame.part.type === "text" && frame.part.text === "Found it.")).toBe(true);
    expect(frames.some((frame) =>
      (frame.type === "turn.part_updated" || frame.type === "turn.part_appended")
      && frame.part.type === "text" && frame.part.text === replyText)).toBe(true);
    expect(frames.some((frame) => frame.type === "turn.state_changed" && frame.state === "done")).toBe(true);
  });

  it("stays working until the reply is written, then reports done", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("run-5");
    // The adapter has returned and the Run is terminal, but finalization has
    // not written the message yet. A client told `done` here would fetch a
    // reply that does not exist.
    await appendRunEvent("run-5", 0, "state_transition", { metadata: { state: "succeeded" } });
    await db.pool!.query("UPDATE runs SET status='succeeded' WHERE id='run-5'");
    await db.pool!.query(
      `UPDATE runs SET model_override_json = jsonb_build_object('chat_turn', jsonb_build_object('schema_version','chat_turn.v1'))
        WHERE id='run-5'`);

    const midway = (await app.inject({ method: "GET", url: "/api/v1/runs/run-5/turn" })).json() as RunTurn;
    expect(midway.state).toBe("working");

    await appendRunEvent("run-5", 1, "chat_completed", { status: "succeeded" });
    const finished = (await app.inject({ method: "GET", url: "/api/v1/runs/run-5/turn" })).json() as RunTurn;
    expect(finished.state).toBe("done");
  });

  it("keeps a host chat turn working until its reply is written, too", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("run-7");
    await db.pool!.query(
      // The `direct` shape: an Agent chat on a paired host, which is exactly
      // the surface this terminal ordering affects.
      `INSERT INTO host_threads (id, workspace_mode, runtime_key, runtime_installation,
                                 agent_id, container_kind, container_user_id,
                                 retired_vendor_session_ids, status, created_by_user_id, created_at, updated_at)
       VALUES ('thread-7', 'managed', 'claude_code', 'own', $1, 'direct', $2,
               '[]'::jsonb, 'active', $2, now(), now())`,
      ["agent-run-7", USER]);
    await db.pool!.query(
      `UPDATE runs SET status='succeeded', host_task_thread_id='thread-7',
              model_override_json = jsonb_build_object('chat_turn', jsonb_build_object('schema_version','chat_turn.v1'))
        WHERE id='run-7'`);
    // The host writes this from inside the adapter, before it returns — the
    // same "too early" as the managed side's `state_transition`.
    await db.pool!.query(
      `INSERT INTO host_thread_events (id, host_task_thread_id, run_id, event_index, event_type, status, created_at)
       VALUES (gen_random_uuid()::text, 'thread-7', 'run-7', 0, 'status', 'run_succeeded', now())`);

    const midway = (await app.inject({ method: "GET", url: "/api/v1/runs/run-7/turn" })).json() as RunTurn;
    expect(midway.source).toBe("host_thread_events");
    expect(midway.state).toBe("working");

    // `chat_completed` goes to `run_events` whichever host ran the turn, so
    // the host projection cannot see its own terminal — the read model reads
    // it separately.
    await appendRunEvent("run-7", 0, "chat_completed", { status: "succeeded" });
    const finished = (await app.inject({ method: "GET", url: "/api/v1/runs/run-7/turn" })).json() as RunTurn;
    expect(finished.state).toBe("done");
  });

  it("binds each launch's output links to that launch's delivery and streams them as they become openable", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("run-8");
    await db.pool!.query(
      `INSERT INTO host_threads (id, workspace_mode, runtime_key, runtime_installation,
                                 agent_id, container_kind, container_user_id,
                                 retired_vendor_session_ids, status, created_by_user_id, created_at, updated_at)
       VALUES ('thread-8', 'managed', 'claude_code', 'own', $1, 'direct', $2,
               '[]'::jsonb, 'active', $2, now(), now())`,
      ["agent-run-8", USER]);
    const [launchA, launchB] = ["launch-8-a", "launch-8-b"];
    await db.pool!.query(`UPDATE runs SET status='running', host_task_thread_id='thread-8' WHERE id='run-8'`);
    await db.pool!.query(
      `INSERT INTO run_attempts (id, space_id, run_id, attempt_number, status, launch_id, created_at, updated_at)
       VALUES (gen_random_uuid()::varchar, $1, 'run-8', 1, 'running', $2, now(), now())`, [SPACE, launchB]);
    await db.pool!.query(
      `INSERT INTO host_thread_events (id, host_task_thread_id, run_id, attempt_number, launch_id, event_index, event_type, text, created_at)
       VALUES (gen_random_uuid()::text, 'thread-8', 'run-8', 1, $1, 0, 'assistant_text', 'First [p](/__run_output__/p.txt)', now()),
              (gen_random_uuid()::text, 'thread-8', 'run-8', 1, $2, 1, 'assistant_text', 'Then [p](/__run_output__/p.txt)', now())`,
      [launchA, launchB]);
    const output = (launch: string, content: string) => db.pool!.query(
      `INSERT INTO artifacts (id, space_id, run_id, artifact_type, title, content, mime_type, exportable, export_formats_json,
         preview, created_at, updated_at, metadata_json, visibility, owner_user_id, trust_level)
       VALUES (gen_random_uuid()::varchar, $1, 'run-8', 'remote_output', 'p.txt', $2, 'text/plain', true, '["text/plain"]'::jsonb,
         false, now(), now(), $3::jsonb, 'space_shared', $4, 'unknown')`,
      [SPACE, content, JSON.stringify({ source_filename: "p.txt", launch_id: launch }), USER]);
    await output(launchA, "A");
    const turn = (await app.inject({ method: "GET", url: "/api/v1/runs/run-8/turn" })).json() as RunTurn;
    const refs = turn.parts.flatMap((part) => part.type === "text" ? [part.output_ref] : []);
    expect(refs).toHaveLength(2);
    expect(refs[0]).not.toBe(refs[1]);
    expect(JSON.stringify(turn)).not.toContain(launchA);
    expect(turn.outputs).toEqual([{ ref: refs[0], state: "delivered", files: ["p.txt"] }, { ref: refs[1], state: "pending", files: [] }]);

    const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();
    try {
      const response = await fetch(`${baseUrl}/api/v1/runs/run-8/turn/stream`, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let pending = "";
      const nextFrame = async (): Promise<TurnStreamFrame> => {
        for (;;) {
          const boundary = pending.indexOf("\n\n");
          if (boundary !== -1) {
            const data = /^data: (.*)$/m.exec(pending.slice(0, boundary))?.[1];
            pending = pending.slice(boundary + 2);
            if (data) return JSON.parse(data) as TurnStreamFrame;
          } else {
            const chunk = await reader.read();
            if (chunk.done) throw new Error("Turn stream ended before the expected frame");
            pending += decoder.decode(chunk.value, { stream: true });
          }
        }
      };
      expect(await nextFrame()).toMatchObject({ type: "turn.snapshot", turn: { outputs: turn.outputs } });
      await output(launchB, "B");
      expect(await nextFrame()).toMatchObject({
        type: "turn.state_changed",
        state: "working",
        outputs: [{ ref: refs[0], state: "delivered", files: ["p.txt"] }, { ref: refs[1], state: "delivered", files: ["p.txt"] }],
      });
    } finally {
      controller.abort();
    }
  });

  it("reports a paused turn as blocked, and says which kind of waiting it is", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    // Three paths pause a Run. An authorization request sets an id; a
    // supervisor hold sets a flag; a policy that requires approval on a run
    // action sets neither — and that third one is an approval, so the flag is
    // what tells them apart, not the presence of the id.
    for (const [runId, errorJson, expected] of [
      ["run-auth", { authorization_request_id: "authorization-1" }, "authorization"],
      ["run-supervisor", { supervisor_review: true }, "run_decision"],
      ["run-policy", { error_code: "policy_requires_approval" }, "authorization"],
    ] as const) {
      await seedManagedRun(runId);
      await db.pool!.query(
        "UPDATE runs SET status='waiting_for_review', error_json=$2::jsonb WHERE id=$1",
        [runId, JSON.stringify(errorJson)]);
      const turn = (await app.inject({ method: "GET", url: `/api/v1/runs/${runId}/turn` })).json() as RunTurn;
      expect(turn.state).toBe("blocked");
      expect(turn.blocked_on).toBe(expected);
    }
  });

  it("reports a Run its host queued behind another writer of the directory as blocked on the workspace until it launches", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("run-queued");
    await db.pool!.query("UPDATE runs SET status='running' WHERE id='run-queued'");
    const connection = { send: (frame: unknown) => { sent.push(frame as Record<string, unknown>); }, close: () => undefined };
    const sent: Record<string, unknown>[] = [];
    sharedHostConnectionRegistry.registerConnection("host-turn-test", connection);
    try {
      const completion = sharedHostConnectionRegistry.dispatchLaunch("host-turn-test", "run-queued", { argv: ["claude"] });
      const launchId = String(sent.at(-1)!.launch_id);
      sharedHostConnectionRegistry.receiveWaitingForWorkspace("host-turn-test", "run-queued", launchId);
      const waiting = (await app.inject({ method: "GET", url: "/api/v1/runs/run-queued/turn" })).json() as RunTurn;
      expect(waiting).toMatchObject({ state: "blocked", blocked_on: "workspace" });

      sharedHostConnectionRegistry.receiveLaunched("host-turn-test", "run-queued", launchId);
      const running = (await app.inject({ method: "GET", url: "/api/v1/runs/run-queued/turn" })).json() as RunTurn;
      expect(running).toMatchObject({ state: "working", blocked_on: null });
      sharedHostConnectionRegistry.receiveComplete("host-turn-test", "run-queued", { exit_code: 0, timed_out: false, error: null }, launchId);
      await completion;
    } finally {
      sharedHostConnectionRegistry.unregisterConnection("host-turn-test", connection);
    }
  });

  it("fails a turn whose Run was reaped without writing any event, and says why", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("run-6");
    // The stale-run reaper marks `orphaned` in one statement that appends no
    // run event at all. A stream that waited for the log would poll forever,
    // and a turn with no diagnostic would leave the person with nothing but
    // a generic failure.
    await db.pool!.query("UPDATE runs SET status='orphaned' WHERE id='run-6'");
    const turn = (await app.inject({ method: "GET", url: "/api/v1/runs/run-6/turn" })).json() as RunTurn;
    expect(turn.state).toBe("failed");
    expect(turn.parts).toContainEqual(expect.objectContaining({
      type: "diagnostic", level: "error", text: expect.stringContaining("abandoned"),
    }));
  });

  it("carries the real reason a turn failed, not a generic message", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("run-8");
    // A preparation failure — no credential, denied by policy — never reaches
    // the runtime, so there is no runtime `error` event to describe it. The
    // reason lives on the terminal event and on the Run row, and the turn has
    // to carry it or the person is told only that "something" went wrong.
    await appendRunEvent("run-8", 0, "adapter_completed", {
      status: "failed", summary: "Adapter did not run.",
    });
    await db.pool!.query(
      `UPDATE run_events SET error_code='cli_credential_unavailable',
              error_message='No credential profile is available for this runtime.'
        WHERE run_id='run-8' AND event_type='adapter_completed'`);
    await db.pool!.query("UPDATE runs SET status='failed' WHERE id='run-8'");

    const turn = (await app.inject({ method: "GET", url: "/api/v1/runs/run-8/turn" })).json() as RunTurn;
    expect(turn.state).toBe("failed");
    expect(turn.parts).toContainEqual(expect.objectContaining({
      type: "diagnostic",
      level: "error",
      text: "No credential profile is available for this runtime.",
      error_code: "cli_credential_unavailable",
    }));
  });

  it.each(TURN_STREAM_CLIENTS)("retracts the live prose once the persisted reply is in the projection (a client that takes %s)", async (takes, headers) => {
    if (!db.available || !app) return;
    const runId = `run-9-${takes}`;
    await seedManagedRun(runId);
    await db.pool!.query("UPDATE runs SET status='running' WHERE id=$1", [runId]);
    await db.pool!.query(
      `INSERT INTO sessions (id,space_id,user_id,status,created_at,updated_at) VALUES ('sess9',$1,$2,'active',now(),now())`, [SPACE, USER]);

    const client = openTurnStream(`${await app.listen({ host: "127.0.0.1", port: 0 })}/api/v1/runs/${runId}/turn/stream`, headers);
    try {
      publishChatTextDelta(runId, "The ");
      await client.until(() => liveTexts(client.frames).at(-1) === "The ");
      publishChatTextDelta(runId, "answer.");
      await client.until(() => liveTexts(client.frames).at(-1) === "The answer.");
      await db.pool!.query(
        `INSERT INTO messages (id,space_id,session_id,user_id,role,content,run_id,path_depth,branch_path,created_at)
         VALUES ('m9',$1,'sess9',$2,'assistant','The answer.',$3,0,'/',now())`, [SPACE, USER, runId]);
      await db.pool!.query("UPDATE sessions SET head_message_id='m9' WHERE id='sess9'");
      await appendRunEvent(runId, 0, "chat_completed", { status: "succeeded" });
      await db.pool!.query("UPDATE runs SET status='succeeded' WHERE id=$1", [runId]);
      expect(await client.done).toBe(200);
    } finally { client.abort(); }

    // The live copy is retracted with an empty text once its persisted twin
    // arrives, so a client that keeps it beside the list stops showing both.
    expect(client.frames.map((frame) => frame.data)).toContainEqual(expect.objectContaining({
      type: "turn.part_updated", part: expect.objectContaining({ type: "text", streamed: true, text: "" }) }));
    expect(receivedTurns(client.frames).at(-1)).toMatchObject({ live: null, turn: { state: "done", parts: [{ type: "text", text: "The answer." }] } });
  });

  it("sends each piece of a growing host reply once to a client that takes what a text went on with, and brings both kinds of client to the recorded turn", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("run-grow");
    await db.pool.query(
      `INSERT INTO host_threads (id, workspace_mode, runtime_key, runtime_installation, agent_id, container_kind, container_user_id,
                                 retired_vendor_session_ids, status, created_by_user_id, created_at, updated_at)
       VALUES ('thread-grow', 'managed', 'claude_code', 'own', 'agent-run-grow', 'direct', $1, '[]'::jsonb, 'active', $1, now(), now())`, [USER]);
    await db.pool.query(`UPDATE runs SET status='running', host_task_thread_id='thread-grow' WHERE id='run-grow'`);
    const url = `${await app.listen({ host: "127.0.0.1", port: 0 })}/api/v1/runs/run-grow/turn`;
    const clients = TURN_STREAM_CLIENTS.map(([, headers]) => openTurnStream(`${url}/stream`, headers));
    const pieces = ["先看 README。\n", "再读 😀 文件。\n", "答案是 42。"];
    try {
      for (const [index, piece] of pieces.entries()) {
        await db.pool.query(
          `INSERT INTO host_thread_events (id, host_task_thread_id, run_id, event_index, event_type, text, created_at)
           VALUES (gen_random_uuid()::text, 'thread-grow', 'run-grow', $1::int, 'assistant_text', $2, now() + $1::int * interval '1 minute')`, [index, piece]);
        const text = pieces.slice(0, index + 1).join("");
        for (const client of clients) await client.until(() => receivedTurns(client.frames).at(-1)?.turn.parts.some((part) => "text" in part && part.text === text) ?? false);
      }
      await db.pool.query("UPDATE runs SET status='succeeded' WHERE id='run-grow'");
      for (const client of clients) expect(await client.done).toBe(200);
      const recorded = await (await fetch(url)).json() as RunTurn;
      expect(recorded.parts).toMatchObject([{ type: "text", text: pieces.join(""), marks: [{}, {}] }]);
      for (const client of clients) expect(receivedTurns(client.frames).at(-1)!.turn).toMatchObject({ state: "done", parts: recorded.parts });
    } finally { for (const client of clients) client.abort(); }
    const [whole, appended] = clients;
    expect(whole!.frames.map((frame) => frame.event)).not.toContain("turn.text_appended");
    for (const [index, piece] of pieces.entries()) {
      expect(appended!.text().split(JSON.stringify(piece).slice(1, -1))).toHaveLength(2);
      // The time a later piece was written comes with it, and once as well.
      if (index) expect(appended!.text().split(`"offset":${pieces.slice(0, index).join("").length}`)).toHaveLength(2);
    }
  });

  it("sends the live prose whole again after a mid-stream snapshot and to whoever opens the stream later", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    await seedManagedRun("run-restart");
    await db.pool.query("UPDATE runs SET status='running' WHERE id='run-restart'");
    for (const index of [0, 1]) await appendRunEvent("run-restart", index, "tool_call_started", { status: "running", metadata: { call_id: `c${index}`, tool_name: "grep" } });
    const url = `${await app.listen({ host: "127.0.0.1", port: 0 })}/api/v1/runs/run-restart/turn/stream`;
    const [, headers] = TURN_STREAM_CLIENTS[1]!;
    const opened = [openTurnStream(url, headers)];
    const shows = (text: string) => Promise.all(opened.map((client) => client.until(() => liveTexts(client.frames).at(-1) === text)));
    try {
      // An emoji split between two flushes.
      publishChatTextDelta("run-restart", "Reading \ud83d");
      await shows("Reading \ud83d");
      publishChatTextDelta("run-restart", "\ude00 the file");
      await shows("Reading 😀 the file");
      // A newer attempt has fewer steps, so the turn goes out again as a snapshot.
      await db.pool.query(`INSERT INTO run_events(id,space_id,run_id,event_index,event_type,status,summary,attempt_number,metadata_json,created_at)
        VALUES(gen_random_uuid(),$1,'run-restart',2,'warning','succeeded','retry',2,'{}',now())`, [SPACE]);
      const [first] = opened;
      await first!.until(() => first!.frames.filter((frame) => frame.event === "turn.snapshot").length === 2);
      await shows("Reading 😀 the file");
      opened.push(openTurnStream(url, headers));
      await shows("Reading 😀 the file");
      publishChatTextDelta("run-restart", " now");
      await shows("Reading 😀 the file now");
      const afterSnapshot = first!.frames.slice(first!.frames.findLastIndex((frame) => frame.event === "turn.snapshot") + 1);
      expect(afterSnapshot.flatMap(({ event, data }) => event ? [data] : [])).toMatchObject([
        { type: "turn.part_updated", part: { text: "Reading 😀 the file", streamed: true } },
        { type: "turn.text_appended", streamed: true, from: 19, text: " now" },
      ]);
    } finally { for (const client of opened) client.abort(); }
  });
});
