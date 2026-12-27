import { withResumeCheck } from "../src/modules/runs/resumeCheck.js";
import { PgRouteDecisionRepository } from "../src/modules/routing/repository.js";
import { withTransaction } from "../src/db/tx.js";
import { PgHostThreadRepository } from "../src/modules/hosts/threadRepository.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { PgRunRepository, type AgentRunRecord } from "../src/modules/runs/repository.js";
import { updateSpaceRetrievalSettings } from "../src/modules/retrieval/settings.js";
import { recallNote } from "../src/modules/agents/noteRecall.js";
import { recordScopedRelease, scopedNoteRelease, releaseScopedPrompt, stageScopedPrompt, scopedReleaseMemo } from "../src/modules/agents/scopedNoteContext.js";
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { roomsModule } from "../src/modules/rooms/routeModule.js";
import { runsModule } from "../src/modules/runs/routeModule.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { PgSessionRepository } from "../src/modules/sessions/repository.js";
import { ConversationExecutionContextService } from "../src/modules/sessions/executionContextService.js";
import {
  observeOperationQuery,
  operationTransaction,
  operationTransactionHost,
  roomSendTransaction,
} from "../src/db/operationTransaction.js";
import {
  __resetOperationTimingThrottleForTests,
  classifySqlStatement,
  OperationTimingTracker,
} from "../src/modules/systemActions/operations/timing.js";
import { buildModuleServer } from "./support/moduleServer.js";
import {
  seedAgentWithVersion,
  seedRoomManager,
  seedRun,
  seedServerHost,
  seedSpaceOwnerProject,
} from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { rollBackAndRelease, startRacing, waitForBlockedBy } from "./support/lockWait.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename, { max: 5 });

function captureLogLines() {
  const rawChunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      rawChunks.push(chunk.toString("utf8"));
      callback();
    },
  });
  return {
    stream,
    rawText: () => rawChunks.join(""),
    entries: () =>
      rawChunks
        .join("")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

describe("SQL statement classifier for operation timing", () => {
  it("classifies locks, transaction control, operation core, and DML without leaking literals", () => {
    expect(classifySqlStatement("BEGIN")).toBe("tx.control");
    expect(classifySqlStatement("SAVEPOINT operation_work")).toBe("tx.control");
    expect(classifySqlStatement("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")).toBe("lock.advisory");
    expect(classifySqlStatement("SELECT pg_try_advisory_xact_lock($1::integer,$2::integer) AS locked")).toBe("lock.advisory_try");
    expect(classifySqlStatement("SELECT pg_try_advisory_xact_lock_shared(hashtextextended($1,0)) AS locked")).toBe("lock.advisory_try");
    expect(classifySqlStatement("SELECT id FROM runs WHERE id=$1 AND space_id=$2 FOR UPDATE")).toBe("lock.runs");
    expect(classifySqlStatement("SELECT id FROM projects WHERE id=$1 FOR KEY SHARE")).toBe("lock.projects");
    expect(classifySqlStatement("SELECT * FROM rooms room WHERE room.id=$1 FOR UPDATE OF room")).toBe("lock.rooms");
    expect(classifySqlStatement("SELECT * FROM operation_idempotency WHERE id=$1 FOR UPDATE")).toBe("lock.op_idempotency");
    expect(classifySqlStatement("SELECT * FROM operation_idempotency WHERE space_id=$1 AND idempotency_key=$2")).toBe("op.idempotency");
    expect(classifySqlStatement("INSERT INTO policy_decision_records(id) VALUES ($1)")).toBe("op.policy");
    expect(classifySqlStatement("INSERT INTO operation_idempotency(id,space_id) VALUES ($1,$2)")).toBe("op.idempotency");
    expect(classifySqlStatement("UPDATE operation_idempotency SET state='succeeded' WHERE id=$1")).toBe("op.idempotency");
    expect(classifySqlStatement("INSERT INTO messages(id, content) VALUES ($1, 'SECRET_TEXT_123')")).toBe("insert.messages");
    expect(
      classifySqlStatement(
        "/* mark cancelling */ WITH updated AS (UPDATE runs SET status='cancelling' WHERE id=$1 RETURNING id) SELECT * FROM updated",
      ),
    ).toBe("update.runs");
    expect(
      classifySqlStatement("WITH scoped AS (SELECT id FROM rooms) SELECT * FROM scoped JOIN sessions s ON s.room_id=scoped.id"),
    ).toBe("select.rooms");
    expect(
      classifySqlStatement("WITH a AS (SELECT 1), b AS (SELECT 1) SELECT * FROM b"),
    ).toBe("select.other");
    expect(
      classifySqlStatement("WITH a AS (SELECT 1 AS id), b AS (SELECT id FROM messages) SELECT * FROM b"),
    ).toBe("select.messages");
  });

  it("keeps try-lock duration out of the wait-capable lock bucket and never stores SQL text", () => {
    const logs: Array<Record<string, unknown>> = [];
    const tracker = new OperationTimingTracker("room.message.send", {
      logger: {
        info: (payload: unknown) => { logs.push(payload as Record<string, unknown>); },
        warn: (payload: unknown) => { logs.push(payload as Record<string, unknown>); },
        debug: (payload: unknown) => { logs.push(payload as Record<string, unknown>); },
      },
      entry: "actions_route",
      startedAt: performance.now(),
      authMs: 1,
    });
    tracker.recordSql("SELECT pg_try_advisory_xact_lock($1::integer,$2::integer) AS locked", 12);
    tracker.recordSql("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", 40);
    tracker.recordSql("SELECT * FROM operation_idempotency WHERE id=$1 FOR UPDATE", 8);
    tracker.emit({ httpStatus: 201, replayed: false, outcome: "succeeded" });
    expect(logs).toHaveLength(1);
    expect(logs[0]!.sql_count).toBe(3);
    expect(logs[0]!.sql_lock_ms).toBe(48);
    const classes = (logs[0]!.sql_classes as Array<{ class: string }>).map((entry) => entry.class);
    expect(classes).toEqual(expect.arrayContaining(["lock.advisory_try", "lock.advisory", "lock.op_idempotency"]));
    expect(JSON.stringify(logs[0])).not.toContain("pg_try_advisory_xact_lock");
    expect(JSON.stringify(logs[0])).not.toContain("operation_idempotency WHERE");
  });
});

describe("Operation timing observer isolation", () => {
  it("does not fail a successful query or replace a SQL error when the observer throws", async () => {
    const host = {
      query: async <Row>(sql: string) => {
        if (sql.includes("fail")) throw new Error("sql boom");
        return { rows: [{ ok: true }] as Row[], rowCount: 1, command: "SELECT", oid: 0, fields: [] };
      },
    };
    const throwing = () => {
      throw new Error("observer boom");
    };
    await expect(observeOperationQuery(host, "SELECT 1", undefined, throwing)).resolves.toMatchObject({
      rows: [{ ok: true }],
    });
    await expect(observeOperationQuery(host, "SELECT fail", undefined, throwing)).rejects.toThrow("sql boom");

    const port = operationTransaction(host, throwing);
    expect(operationTransactionHost(port.db)).toBe(host);
    await expect(port.db.query("SELECT 1")).resolves.toMatchObject({ rows: [{ ok: true }] });
    await expect(port.db.query("SELECT fail")).rejects.toThrow("sql boom");
    port.close();
  });
});

it("reuses bounded Room send statements with current parameters and the original transaction guards", async ctx => {
  if (!db.available) return ctx.skip();
  const client = await db.pool.connect();
  const marker = randomUUID();
  const sql = `SELECT $1::text AS value /* ${marker} ${"padding ".repeat(32)} /* nested */ */`;
  const port = roomSendTransaction(client);
  try {
    await client.query("BEGIN");
    expect(operationTransactionHost(port.db)).toBe(client);
    for (const value of [randomUUID(), randomUUID()]) {
      expect((await port.db.query(sql, [value])).rows).toEqual([{ value }]);
    }
    const prepared = await client.query("SELECT statement FROM pg_prepared_statements WHERE statement = $1", [sql]);
    expect(prepared.rows).toEqual([{ statement: sql }]);
    await expect(port.db.query(sql + "; COMMIT", ["ignored"])).rejects.toThrow("transaction control refused");
    await expect(port.db.query(sql + ", set_config('application_name', $1, false)", ["ignored"]))
      .rejects.toThrow("session settings refused");

    // More SQL shapes than the per-client budget must still run normally.
    for (let i = 0; i < 100; i++) {
      expect((await port.db.query(sql + ` /* ${i} */`, [String(i)])).rows[0]?.value).toBe(String(i));
    }
    const count = await client.query("SELECT count(*)::int AS n FROM pg_prepared_statements WHERE strpos(statement, $1)>0 AND name LIKE 'room_send_%'", [marker]);
    expect(count.rows[0].n).toBeLessThanOrEqual(96);
  } finally {
    port.close();
    await client.query("ROLLBACK").finally(() => client.release(true));
  }
  await expect(port.db.query(sql, ["expired"])).rejects.toThrow("Operation transaction expired");
});

describe("Phased structured timing on normal room.message.send and run.stop entries", () => {
  const space = randomUUID();
  const user = randomUUID();
  const project = randomUUID();
  const agent = randomUUID();
  const version = randomUUID();
  const hostId = randomUUID();
  const profileId = randomUUID();
  let roomId = "";
  let sessionId = "";

  beforeEach(async () => {
    __resetOperationTimingThrottleForTests();
    __setAuthIdentityForTests(null);
    if (!db.available) return;
    await resetTables(db.pool, ["users", "spaces", "hosts", "machines"], { cascade: true });
    const { now } = await seedSpaceOwnerProject(db.pool, { space, owner: user, project });
    await seedAgentWithVersion(db.pool, { agent, version, space, owner: user, now });
    await seedServerHost(db.pool, { id: hostId, now });
    roomId = (
      await db.pool.query<{ id: string }>(
        "SELECT id FROM rooms WHERE space_id=$1 AND is_mainline=true LIMIT 1",
        [space],
      )
    ).rows[0]!.id;
    await seedRoomManager(db.pool, { space, room: roomId, agent, now });
    await db.pool.query(
      `INSERT INTO agent_runtime_profiles (
         id, space_id, agent_id, name, runtime_key, backend_mode, execution_host_id,
         workspace_location_id, workspace_mode, runtime_installation, runtime_config_json,
         runtime_policy_json, enabled, is_default, created_at, updated_at
       ) VALUES ($1, $2, $3, 'Test CLI', 'claude_code', 'runtime_native', $4, NULL, 'managed', 'managed:1.0.0', '{}'::jsonb, '{}'::jsonb, true, false, $5, $5)`,
      [profileId, space, agent, hostId, now],
    );
    const conversation = await new PgSessionRepository(db.pool).createRoomConversation({
      space_id: space,
      room_id: roomId,
      project_id: project,
      project_folder_id: null,
      title: "Timing test conversation",
      metadata: {},
    });
    sessionId = conversation.id;
    await new ConversationExecutionContextService(db.pool).initialize(
      { spaceId: space, userId: user },
      sessionId,
      {
        selection: { execution_host_id: hostId, primary: { kind: "managed" } },
        runtime: {
          agent_id: agent,
          runtime_profile_id: profileId,
          runtime_key: "claude_code",
          runtime_installation: "managed:1.0.0",
        },
      },
    );
  });

  afterEach(() => {
    __resetOperationTimingThrottleForTests();
    __setAuthIdentityForTests(null);
  });

  it("emits phased timing for room.message.send and run.stop without logging secrets or changing semantics", async (ctx) => {
    if (!db.available) return ctx.skip();

    const logs = captureLogLines();
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_LOG_LEVEL: "info" });
    const app = buildModuleServer(config, [roomsModule, runsModule, systemActionsModule], {
      logStream: logs.stream,
    });
    __setAuthIdentityForTests({ spaceId: space, userId: user });

    const secretMessage = "SECRET_USER_MESSAGE_PAYLOAD_987654321";
    const secretStopReason = "SECRET_STOP_REASON_123456789";
    const secretBearer = "Bearer sk-live-secret-token-should-never-log";

    try {
      // 1. Normal room.message.send entry
      const sendRes = await app.inject({
        method: "POST",
        url: `/api/v1/rooms/${roomId}/conversations/${sessionId}/messages`,
        headers: {
          "idempotency-key": randomUUID(),
          authorization: secretBearer,
        },
        payload: {
          content: secretMessage,
          backends: [{ agent_id: agent, runtime_profile_id: profileId }],
        },
      });
      expect(sendRes.statusCode, sendRes.body).toBe(201);
      const sendData = sendRes.json().data as { status: string; run_ids: string[]; message_id: string };
      expect(sendData.status).toBe("sent");
      expect(sendData.run_ids).toHaveLength(1);
      const runId = sendData.run_ids[0]!;

      // A second immediate fast room.message.send (queued) is throttled at `info` level
      const secondSend = await app.inject({
        method: "POST",
        url: `/api/v1/rooms/${roomId}/conversations/${sessionId}/messages`,
        headers: { "idempotency-key": randomUUID() },
        payload: { content: "Second fast message", queue: true },
      });
      expect(secondSend.statusCode, secondSend.body).toBe(201);
      expect(secondSend.json().data.status).toBe("queued");

      // 2. Normal run.stop entry (route adapter)
      const stopRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/runs/${runId}/stop`,
        headers: {
          "idempotency-key": randomUUID(),
          authorization: secretBearer,
        },
        payload: { reason: secretStopReason },
      });
      expect(stopRes.statusCode, stopRes.body).toBe(200);
      expect(["cancelling", "cancelled"]).toContain(stopRes.json().data.status);

      // 3. Untimed operation emits no "operation timing" line
      const draftRes = await app.inject({
        method: "POST",
        url: `/api/v1/rooms/${roomId}/conversations`,
        headers: { "idempotency-key": randomUUID() },
        payload: { reuse_open_draft: false },
      });
      expect(draftRes.statusCode, draftRes.body).toBe(201);

      // 4. Generic /api/v1/actions/run.stop entry (after resetting fast throttle)
      __resetOperationTimingThrottleForTests();
      const actionsStopRes = await app.inject({
        method: "POST",
        url: "/api/v1/actions/run.stop",
        headers: { "idempotency-key": randomUUID() },
        payload: { run_id: runId, reason: secretStopReason },
      });
      expect(actionsStopRes.statusCode, actionsStopRes.body).toBe(200);

      const timingEntries = logs.entries().filter((entry) => entry.msg === "operation timing");
      const sendTimings = timingEntries.filter((entry) => entry.operation === "room.message.send");
      const stopTimings = timingEntries.filter((entry) => entry.operation === "run.stop");

      // Throttling keeps the second fast send from spamming info logs; untimed ops emit nothing.
      // A first send over the slow limit is a warning, which throttles nothing.
      expect(sendTimings.length).toBeGreaterThan(0);
      expect(sendTimings.filter((entry) => entry.level === 30).length).toBeLessThanOrEqual(1);
      expect(stopTimings).toHaveLength(2);
      expect(timingEntries.some((entry) => entry.operation === "room.conversation.create")).toBe(false);

      const sendLog = sendTimings[0]!;
      expect(sendLog).toMatchObject({
        operation: "room.message.send",
        entry: "route_adapter",
        http_status: 201,
        replayed: false,
        outcome: "succeeded",
        tx_outcome: "committed",
      });
      for (const field of [
        "total_ms", "auth_ms", "admit_ms", "tx_connect_ms", "tx_begin_ms",
        "resolve_ms", "reserve_ms", "actor_ms", "authorize_ms", "policy_ms",
        "execute_ms", "record_ms", "tx_commit_ms", "tx_total_ms", "after_commit_ms",
        "other_ms", "sql_count", "sql_total_ms", "sql_lock_ms",
      ]) {
        expect(typeof sendLog[field], field).toBe("number");
        expect(sendLog[field] as number, field).toBeGreaterThanOrEqual(0);
      }
      expect(sendLog.sql_count as number).toBeGreaterThan(5);
      expect(sendLog.slowest_sql).toMatchObject({
        class: expect.any(String),
        phase: expect.any(String),
        duration_ms: expect.any(Number),
      });
      const sendClasses = (sendLog.sql_classes as Array<{ class: string }>).map((c) => c.class);
      expect(sendClasses.length).toBeGreaterThan(0);
      expect(sendClasses.length).toBeLessThanOrEqual(8);

      const routeStopLog = stopTimings.find((entry) => entry.entry === "route_adapter")!;
      expect(routeStopLog).toMatchObject({
        operation: "run.stop",
        entry: "route_adapter",
        http_status: 200,
        tx_outcome: "committed",
      });
      const stopClasses = (routeStopLog.sql_classes as Array<{ class: string }>).map((c) => c.class);
      expect(stopClasses).toContain("lock.runs");
      expect(routeStopLog.after_commit_phases).toMatchObject({
        cancel_load_ms: expect.any(Number),
      });

      const actionsStopLog = stopTimings.find((entry) => entry.entry === "actions_route")!;
      expect(actionsStopLog).toMatchObject({
        operation: "run.stop",
        entry: "actions_route",
        http_status: 200,
        tx_outcome: "committed",
      });

      // Secret/content hygiene: neither message bodies, stop reasons, nor credentials reach logs.
      const rawLog = logs.rawText();
      expect(rawLog).not.toContain(secretMessage);
      expect(rawLog).not.toContain(secretStopReason);
      expect(rawLog).not.toContain(secretBearer);
      expect(rawLog).not.toContain("sk-live-secret-token");
      expect(rawLog).not.toContain("pg_try_advisory_xact_lock");
      expect(rawLog).not.toContain("INSERT INTO operation_idempotency");
    } finally {
      await app.close();
    }
  });

  it("resumes a long Room history at claim and rechecks revocation after the send receipt", async ctx => {
    if (!db.available) return ctx.skip();
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_LOG_LEVEL: "info" });
    await updateSpaceRetrievalSettings(db.pool, space, { external_egress_enabled: true });
    const thread = await new PgHostThreadRepository(db.pool).getOrCreateForConversationAgent({
      executionHostId: hostId, workspaceMode: "managed", spaceId: space, sessionId, agentId: agent,
      runtimeKey: "claude_code", runtimeInstallation: "managed:1.0.0", createdByUserId: user,
    });
    const vendor = randomUUID(), source = randomUUID(), launchId = randomUUID();
    await seedRun(db.pool, { id: source, space, owner: user, agent, version, existingAgent: true });
    await db.pool.query("UPDATE host_threads SET vendor_session_id=$2,last_session_id=session_id WHERE id=$1", [thread.id, vendor]);
    await db.pool.query(`UPDATE runs SET status='running',session_id=$2,project_id=$3,instructed_by_user_id=$4,
      host_task_thread_id=$5,model_override_json=$6 WHERE id=$1`,
    [source, sessionId, project, user, thread.id, {host_thread:{runtime_session_id:vendor}}]);
    await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,launch_id,created_at,updated_at)
      VALUES ($1,$2,$3,1,'running',$4,now(),now())`, [randomUUID(),space,source,launchId]);
    const run = await new PgRunRepository(db.pool).getRun(space, source) as AgentRunRecord;
    const notes = new PgKnowledgeRepository(db.pool);
    for (let n=0; n<5; n++) {
      const term = "example"+n;
      const note = await notes.createNote({spaceId:space,userId:user}, {
        title:term, visibility:"space_shared", primary_project_id:project, plain_text:term,
      });
      const text = await withTransaction(db.pool, tx => recallNote(tx, run, config,
        {launchId, providerId:run.model_provider_id}, () => true, [term]));
      expect(text).toContain(note.id);
    }
    await db.pool.query("UPDATE runs SET status='succeeded' WHERE id=$1", [source]);
    await db.pool.query("UPDATE run_attempts SET status='succeeded' WHERE run_id=$1", [source]);
    // Repeated reads of five real Notes produce distinct receipts. Carry the
    // same evidence through successive turns, without fabricating grants.
    await db.pool.query(`INSERT INTO run_events (id,space_id,run_id,event_index,event_type,status,metadata_json,created_at)
      SELECT gen_random_uuid(),space_id,run_id,1000+row_number() OVER (),event_type,status,metadata_json,now()
      FROM run_events CROSS JOIN generate_series(1,67) WHERE run_id=$1 AND event_type='action_completed'`, [source]);
    const original = (await withTransaction(db.pool, tx => scopedNoteRelease(tx, run, [source])))!;
    expect(original.size).toBe(340);
    const history = Array.from({length:128},()=>randomUUID());
    const inheritedReceipts = [...original];
    for (const id of history) await seedRun(db.pool, {id,space,owner:user,agent,version,existingAgent:true});
    await db.pool.query(`UPDATE runs SET session_id=$2,project_id=$3,instructed_by_user_id=$4,
      host_task_thread_id=$5,model_override_json=$6 WHERE id=ANY($1::varchar[])`,
    [history, sessionId, project, user, thread.id, {host_thread:{runtime_session_id:vendor}}]);
    await withTransaction(db.pool, async tx => {
      for (const [i,id] of history.entries()) {
        const inherited = new Map(inheritedReceipts.slice(0, 100 + i));
        await recordScopedRelease(tx, {...run,id}, inherited);
      }
    });
    const meta = (await db.pool.query("SELECT metadata_json FROM sessions WHERE id=$1",[sessionId])).rows[0]!.metadata_json;
    expect(meta.scoped_note_index.entries).toHaveLength(227);
    expect(meta.scoped_note_index.proofs.length).toBeLessThanOrEqual(5);
    expect(Object.values(meta.scoped_note_dependencies).flat()).toHaveLength(history.length);
    expect((await withTransaction(db.pool,tx=>scopedNoteRelease(tx,run,[history[0]!])))?.size).toBe(100);
    const staged = await withTransaction(db.pool, async tx => {
      const refs = [];
      for (const id of history.slice(-6)) refs.push(await stageScopedPrompt(tx, space, id, "report"));
      return refs.join(" ");
    });
    await withResumeCheck(db.pool, async tx => {
      await recordScopedRelease(tx,run,original);
      const snapshot = async () => (await tx.query("SELECT ctid FROM sessions WHERE id=$1",[sessionId])).rows[0]!.ctid;
      const before = await snapshot();
      expect(await releaseScopedPrompt(tx,run,staged,{config,lock:true,memo:scopedReleaseMemo()})).toBe(Array(6).fill("report").join(" "));
      expect(await snapshot()).toBe(before);
    });
    const released = await withTransaction(db.pool, tx => scopedNoteRelease(tx,run,[source,...history]));
    expect(released?.size).toBe(340);

    const logs = captureLogLines();
    const app = buildModuleServer(config, [roomsModule, runsModule, systemActionsModule], {logStream:logs.stream});
    __setAuthIdentityForTests({spaceId:space,userId:user});
    try {
      __resetOperationTimingThrottleForTests();
      const send = (key: string) => app.inject({
        method: "POST", url: "/api/v1/actions/room.message.send", headers: { "idempotency-key": key },
        payload: { room_id: roomId, session_id: sessionId, content: "Another turn", queue: true, live_target: "auto",
          backends: [{ agent_id: agent, runtime_profile_id: profileId }] },
      });
      const key = randomUUID();
      const holder = await db.pool.connect();
      const sent = await (async () => {
        try {
          await holder.query("BEGIN");
          await holder.query("SELECT object_id FROM notes WHERE space_id=$1 FOR UPDATE", [space]);
          return await send(key);
        } finally {
          await rollBackAndRelease(holder);
        }
      })();
      expect(sent.statusCode, sent.body).toBe(201);
      const data = sent.json().data;
      expect(data.status).toBe("sent");
      const repository = new PgRunRepository(db.pool, config);
      const current = await repository.getAgentRun(space, data.run_ids[0]);
      expect(current?.status).toBe("queued");
      expect(current?.model_override_json).toHaveProperty("host_thread.pending_room_prompt");
      expect((await send(key)).json().data.run_ids).toEqual(data.run_ids);
      const jobs = await db.pool.query(
        "SELECT id FROM jobs WHERE space_id=$1 AND job_type='agent_run' AND payload_json->>'run_id'=$2",
        [space, current!.id],
      );
      expect(jobs.rowCount).toBe(1);
      expect(current?.model_override_json).toMatchObject({ host_thread: { runtime_session_id: vendor } });
      const page = await app.inject({
        method: "GET", url: `/api/v1/rooms/${roomId}/conversations/${sessionId}/messages?limit=1&message_id=${data.message_id}`,
      });
      expect(page.statusCode).toBe(200);
      expect(page.json().items[0].id).toBe(data.message_id);
      const timing = logs.entries().find(entry => entry.operation === "room.message.send" && entry.msg === "operation timing");
      expect(timing?.sql_count).toBeLessThan(150);
      const claim = async (id: string) => {
        const queued = (await repository.getAgentRun(space, id))!;
        await new PgRouteDecisionRepository(db.pool).routeRun(queued);
        const result = await repository.claimRunExecution({
          space_id: space, run_id: id, started_at: new Date().toISOString(), pendingRoomPrompt: true,
        });
        if (result.outcome !== "started") throw new Error(result.outcome);
        expect(result.run.model_override_json).not.toHaveProperty("host_thread.pending_room_prompt");
        return result.run;
      };
      const valid = await claim(current!.id);
      expect(valid.model_override_json).toMatchObject({ host_thread: { runtime_session_id: vendor, fresh: false } });
      expect((await repository.claimRunExecution({
        space_id: space, run_id: valid.id, started_at: new Date().toISOString(), pendingRoomPrompt: true,
      })).outcome).toBe("not_claimed");
      await db.pool.query("UPDATE runs SET status='succeeded',ended_at=now() WHERE id=$1", [valid.id]);
      await db.pool.query("UPDATE host_threads SET dispatch_lock_id=NULL WHERE id=$1", [thread.id]);
      await repository.appendRunEvent({ run_id: valid.id, space_id: space, event_type: "chat_completed", status: "succeeded" });
      const next = await send(randomUUID());
      expect(next.statusCode, next.body).toBe(201);
      expect(next.json().data.status).toBe("sent");

      // One conflicting copy must invalidate the receipt, even among identical copies.
      const conflict = new Map([...structuredClone(original)].slice(-1));
      conflict.values().next().value!.authority.get(user)!.space = "revoked";
      await withTransaction(db.pool,tx=>recordScopedRelease(tx,{...run,id:history[0]!},conflict));
      expect((await withTransaction(db.pool,tx=>scopedNoteRelease(tx,run,[history[1]!])))?.size).toBe(101);
      expect(await withTransaction(db.pool,tx=>scopedNoteRelease(tx,run,[source,history[0]!]))).toBeNull();
      const reset = await claim(next.json().data.run_ids[0]);
      expect(reset.model_override_json).toMatchObject({ host_thread: { runtime_session_id: null, fresh: true, identity_sent: true } });
      expect(reset.prompt).toContain("[Room execution rules]");
      expect(reset.prompt).toContain("You are now in");
      expect(reset.prompt).not.toContain("Another turn");
      expect((await new PgHostThreadRepository(db.pool).getById(thread.id))?.vendor_session_id).toBeNull();
    } finally {
      await app.close();
    }
  }, 30_000);

  it("allows shared Room readers during an ordinary send but waits for roster writers", async ctx => {
    if (!db.available) return ctx.skip();
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
    const app = buildModuleServer(config, [roomsModule, runsModule, systemActionsModule]);
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const holder = await db.pool.connect();
    let done: Promise<void> | undefined;
    try {
      await holder.query("BEGIN");
      const pid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      await holder.query("SELECT id FROM rooms WHERE id=$1 FOR SHARE", [roomId]);
      await holder.query("SAVEPOINT roster");
      await holder.query("SELECT id FROM rooms WHERE id=$1 FOR NO KEY UPDATE", [roomId]);
      const sending = startRacing(app.inject({
        method: "POST", url: "/api/v1/actions/room.message.send", headers: { "idempotency-key": randomUUID() },
        payload: { room_id: roomId, session_id: sessionId, content: "An independent turn", queue: true, live_target: "auto",
          backends: [{ agent_id: agent, runtime_profile_id: profileId }] },
      }));
      done = sending.done;
      await waitForBlockedBy(db.pool, pid, { settled: sending.settled });
      expect(sending.settled()).toBe(false);
      // Leave the reader in place. A send taking a writer lock would time out.
      await holder.query("ROLLBACK TO SAVEPOINT roster");
      const sent = await sending.outcome;
      expect(sent.statusCode, sent.body).toBe(201);
      expect(sent.json().data.status).toBe("sent");
    } finally {
      await rollBackAndRelease(holder);
      await done;
      await app.close();
    }
  });

  it("rolls back a blocked send and allows the same idempotency key to retry", async ctx => {
    if (!db.available) return ctx.skip();
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
    const app = buildModuleServer(config, [roomsModule, runsModule, systemActionsModule]);
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    const key = randomUUID();
    const content = "Retry after contention";
    const send = () => app.inject({
      method: "POST", url: "/api/v1/actions/room.message.send", headers: { "idempotency-key": key },
      payload: { room_id: roomId, session_id: sessionId, content, backends: [{ agent_id: agent, runtime_profile_id: profileId }] },
    });
    const count = async () => (await db.pool.query(
      "SELECT id FROM messages WHERE session_id=$1 AND content=$2", [sessionId, content])).rows.length;
    try {
      const holder = await db.pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM sessions WHERE id=$1 FOR UPDATE", [sessionId]);
        const blocked = await send();
        expect(blocked.statusCode, blocked.body).toBe(503);
        expect(blocked.json().error).toMatchObject({ code: "operation_temporarily_unavailable", retryable: true });
        expect(await count()).toBe(0);
      } finally {
        await rollBackAndRelease(holder);
      }
      const sent = await send();
      expect(sent.statusCode, sent.body).toBe(201);
      expect((await send()).json().data.message_id).toBe(sent.json().data.message_id);
      expect(await count()).toBe(1);
    } finally {
      await app.close();
    }
  });

  it("times POST /api/v1/actions/room.message.send with real idempotency write, replay, and rollback", async (ctx) => {
    if (!db.available) return ctx.skip();

    const logs = captureLogLines();
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_LOG_LEVEL: "info" });
    const app = buildModuleServer(config, [roomsModule, runsModule, systemActionsModule], {
      logStream: logs.stream,
    });
    __setAuthIdentityForTests({ spaceId: space, userId: user });

    const secretMessage = "SECRET_ACTIONS_SEND_PAYLOAD_24680";
    const firstKey = randomUUID();
    const sendBody = {
      room_id: roomId,
      session_id: sessionId,
      content: secretMessage,
      backends: [{ agent_id: agent, runtime_profile_id: profileId }],
    };

    try {
      const sendRes = await app.inject({
        method: "POST",
        url: "/api/v1/actions/room.message.send",
        headers: { "idempotency-key": firstKey },
        payload: sendBody,
      });
      expect(sendRes.statusCode, sendRes.body).toBe(201);
      const sendData = sendRes.json().data as { status: string; run_ids: string[]; message_id: string };
      expect(sendData.status).toBe("sent");
      expect(sendData.run_ids).toHaveLength(1);

      const receipts = await db.pool.query<{ state: string; http_status: number }>(
        "SELECT state, http_status FROM operation_idempotency WHERE space_id=$1 AND operation_id=$2 AND idempotency_key=$3",
        [space, "room.message.send", firstKey],
      );
      expect(receipts.rows).toEqual([{ state: "succeeded", http_status: 201 }]);
      const firstMessages = await db.pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM messages WHERE session_id=$1 AND content=$2",
        [sessionId, secretMessage],
      );
      expect(firstMessages.rows[0]!.n).toBe(1);

      __resetOperationTimingThrottleForTests();
      const replayRes = await app.inject({
        method: "POST",
        url: "/api/v1/actions/room.message.send",
        headers: { "idempotency-key": firstKey },
        payload: sendBody,
      });
      expect(replayRes.statusCode, replayRes.body).toBe(201);
      expect((replayRes.json().data as { message_id: string }).message_id).toBe(sendData.message_id);
      const replayMessages = await db.pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM messages WHERE session_id=$1 AND content=$2",
        [sessionId, secretMessage],
      );
      expect(replayMessages.rows[0]!.n).toBe(1);
      expect(
        (await db.pool.query(
          "SELECT id FROM operation_idempotency WHERE space_id=$1 AND operation_id=$2 AND idempotency_key=$3",
          [space, "room.message.send", firstKey],
        )).rows,
      ).toHaveLength(1);

      const rollbackKey = randomUUID();
      const missingSession = randomUUID();
      __resetOperationTimingThrottleForTests();
      const rollbackRes = await app.inject({
        method: "POST",
        url: "/api/v1/actions/room.message.send",
        headers: { "idempotency-key": rollbackKey },
        payload: { ...sendBody, session_id: missingSession, content: "Rollback message must not persist" },
      });
      expect(rollbackRes.statusCode, rollbackRes.body).toBe(404);
      expect(
        (await db.pool.query(
          "SELECT id FROM operation_idempotency WHERE space_id=$1 AND idempotency_key=$2",
          [space, rollbackKey],
        )).rows,
      ).toEqual([]);
      expect(
        (await db.pool.query(
          "SELECT id FROM messages WHERE session_id=$1 AND content=$2",
          [sessionId, "Rollback message must not persist"],
        )).rows,
      ).toEqual([]);

      __setAuthIdentityForTests(null);
      const denied = await app.inject({
        method: "POST",
        url: "/api/v1/actions/room.message.send",
        headers: { "idempotency-key": randomUUID() },
        payload: { ...sendBody, content: "Unauthenticated send" },
      });
      expect(denied.statusCode, denied.body).toBe(401);

      const timingEntries = logs.entries().filter((entry) => entry.msg === "operation timing" && entry.operation === "room.message.send");
      const firstLog = timingEntries.find((entry) => entry.replayed === false && entry.http_status === 201 && entry.entry === "actions_route");
      const replayLog = timingEntries.find((entry) => entry.replayed === true);
      const rollbackLog = timingEntries.find((entry) => entry.http_status === 404);
      expect(firstLog).toMatchObject({
        operation: "room.message.send",
        entry: "actions_route",
        http_status: 201,
        replayed: false,
        outcome: "succeeded",
        tx_outcome: "committed",
      });
      expect(firstLog!.sql_count as number).toBeGreaterThan(5);
      const firstClasses = (firstLog!.sql_classes as Array<{ class: string }>).map((entry) => entry.class);
      expect(firstClasses).not.toContain("lock.operation_idempotency");
      expect(firstClasses).not.toContain("insert.operation_idempotency");
      expect(replayLog).toMatchObject({
        entry: "actions_route",
        http_status: 201,
        replayed: true,
        tx_outcome: "committed",
      });
      expect(rollbackLog).toMatchObject({
        entry: "actions_route",
        http_status: 404,
        replayed: false,
        tx_outcome: "rolled_back",
      });
      expect(timingEntries.some((entry) => entry.http_status === 401)).toBe(false);

      const rawLog = logs.rawText();
      expect(rawLog).not.toContain(secretMessage);
      expect(rawLog).not.toContain("pg_try_advisory_xact_lock");
      expect(rawLog).not.toContain("INSERT INTO operation_idempotency");
    } finally {
      await app.close();
    }
  });

  it("bounds a blocked stop, commits nothing of it, and runs it once under the same key", async (ctx) => {
    if (!db.available) return ctx.skip();
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [roomsModule, runsModule]);
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    try {
      const sent = await app.inject({
        method: "POST", url: `/api/v1/rooms/${roomId}/conversations/${sessionId}/messages`,
        headers: { "idempotency-key": randomUUID() },
        payload: { content: "Stop under contention", backends: [{ agent_id: agent, runtime_profile_id: profileId }] },
      });
      const runId = (sent.json().data as { run_ids: string[] }).run_ids[0]!;
      const key = randomUUID();
      const stop = () => app.inject({ method: "PATCH", url: `/api/v1/runs/${runId}/stop`, headers: { "idempotency-key": key }, payload: {} });
      const receipts = async () => (await db.pool.query(
        "SELECT state FROM operation_idempotency WHERE operation_id='run.stop' AND idempotency_key=$1", [key])).rows;
      const cancellations = async () => (await db.pool.query(
        "SELECT id FROM jobs WHERE job_type='run_cancellation_reconcile' AND payload_json->>'run_id'=$1", [runId])).rows.length;
      const status = async () => (await db.pool.query("SELECT status FROM runs WHERE id=$1", [runId])).rows[0].status;
      const before = await status();
      const holder = await db.pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM runs WHERE id=$1 FOR UPDATE", [runId]);
        const blocked = await stop();
        expect(blocked.statusCode, blocked.body).toBe(503);
        expect(blocked.json().error).toMatchObject({ code: "operation_temporarily_unavailable", retryable: true });
        expect(await receipts()).toEqual([]);
        expect(await cancellations()).toBe(0);
        expect(await status()).toBe(before);
      } finally {
        await rollBackAndRelease(holder);
      }
      const stopped = await stop();
      expect(stopped.statusCode, stopped.body).toBe(200);
      const replay = await stop();
      expect(replay.statusCode, replay.body).toBe(200);
      expect(await receipts()).toEqual([{ state: "succeeded" }]);
      // The durable intent committed with the receipt, whatever the after-commit stop reached.
      expect(await cancellations()).toBe(1);
      expect(["cancelling", "cancelled"]).toContain(await status());
    } finally {
      await app.close();
    }
  });

  it("attributes real PostgreSQL row-lock waits to lock.runs in authorize phase on run.stop", async (ctx) => {
    if (!db.available) return ctx.skip();

    const logs = captureLogLines();
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_LOG_LEVEL: "info" });
    const app = buildModuleServer(config, [roomsModule, runsModule], { logStream: logs.stream });
    __setAuthIdentityForTests({ spaceId: space, userId: user });

    const holder = await db.pool.connect();
    try {
      const sendRes = await app.inject({
        method: "POST",
        url: `/api/v1/rooms/${roomId}/conversations/${sessionId}/messages`,
        headers: { "idempotency-key": randomUUID() },
        payload: {
          content: "Lock test message",
          backends: [{ agent_id: agent, runtime_profile_id: profileId }],
        },
      });
      expect(sendRes.statusCode, sendRes.body).toBe(201);
      const runId = (sendRes.json().data as { run_ids: string[] }).run_ids[0]!;

      await holder.query("BEGIN");
      const holderPid = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      await holder.query("SELECT id FROM runs WHERE id=$1 AND space_id=$2 FOR UPDATE", [runId, space]);

      const racing = startRacing(
        app.inject({
          method: "PATCH",
          url: `/api/v1/runs/${runId}/stop`,
          headers: { "idempotency-key": randomUUID() },
          payload: {},
        }),
      );
      await waitForBlockedBy(db.pool, holderPid, { settled: racing.settled });
      // The waiter is proven blocked on holderPid. Hold on for longer than any
      // statement of the stop takes, so that the wait is the slowest whatever they cost.
      const heldMs = 250;
      await holder.query("SELECT pg_sleep($1)", [heldMs / 1000]);
      await holder.query("ROLLBACK");
      const stopRes = await racing.outcome;
      expect(stopRes.statusCode, stopRes.body).toBe(200);

      const stopLog = logs.entries().find((entry) => entry.msg === "operation timing" && entry.operation === "run.stop");
      expect(stopLog).toBeDefined();
      expect(stopLog!.slowest_sql).toMatchObject({
        class: "lock.runs",
        phase: "authorize",
      });
      expect(stopLog!.sql_lock_ms as number).toBeGreaterThanOrEqual(heldMs);
      expect(stopLog!.authorize_ms as number).toBeGreaterThanOrEqual(heldMs);
    } finally {
      await rollBackAndRelease(holder);
      await app.close();
    }
  });
});
