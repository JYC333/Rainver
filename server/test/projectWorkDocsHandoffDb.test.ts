import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { ServerConfig } from "../src/config.js";
import { loadRuntimeConfig } from "./support/runtimeConfig.js";
import { agentsModule } from "../src/modules/agents/index.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { sharedHostConnectionRegistry } from "../src/modules/hosts/connectionRegistry.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { JobWorker } from "../src/modules/jobs/worker.js";
import { RuntimeContextPolicyRepository } from "../src/modules/policy/runtimeContextPolicyRepository.js";
import { captureWorkDocEntries, readWorkDocs } from "../src/modules/projectWorkDocs/agentTools.js";
import { appendToSection, createWorkDocument } from "../src/modules/projectWorkDocs/documents.js";
import { authorizeWorkDocsHandoff, revokedWorkDocsSession, workDocsHandoff } from "../src/modules/projectWorkDocs/handoffContext.js";
import { pm } from "../src/modules/projectWorkDocs/method/betterNotesMethod.js";
import { withNoteWrites } from "../src/modules/knowledge/noteWriter.js";
import { enqueueExternalConversationText } from "../src/modules/rooms/externalConversation.js";
import { RoomMessageQueue } from "../src/modules/rooms/messageQueue.js";
import { projectWorkDocsModule } from "../src/modules/projectWorkDocs/index.js";
import { registerProjectWorkDocsJobs } from "../src/modules/projectWorkDocs/reconcile.js";
import { PgSessionRepository } from "../src/modules/sessions/repository.js";
import { ConversationExecutionContextService } from "../src/modules/sessions/executionContextService.js";
import { RoomService } from "../src/modules/rooms/service.js";
import { registerAgentRunHandler } from "../src/modules/runs/agentRunHandler.js";
import { readRunContextTaint } from "../src/modules/runs/contextTaint.js";
import { runAgentRoomToolCall, resolveAgentDelegationToolBinding } from "../src/modules/runs/managedAgentDelegationTools.js";
import { PgRunRepository, type RunRecord } from "../src/modules/runs/repository.js";
import { syncBuiltinPrompts } from "../src/modules/prompts/builtins.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { tasksModule } from "../src/modules/tasks/index.js";
import { ensureDefaultRuntimeProfile, seedAgentWithVersion, seedRoomManager, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { occurrences } from "./support/promptProvenance.js";
import { resetTables } from "./support/resetTables.js";
import { SyntheticAcpHost, type SyntheticAcpPrompt } from "./support/syntheticAcpHost.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { organiserAnswer } from "./support/workDocsAnswers.js";

/**
 * Taking over a Project's work: what one Agent recorded and the organiser wrote reaches a different Agent in its
 * ordinary input, whichever way it is started. Everything is production — the chat route, the Room service, the task
 * route, the `agent_run` handler with its Gateway Delivery and Snapshot, the organiser's reconcile job. Simulated: the
 * Host daemon and vendor CLI behind it (`SyntheticAcpHost`), so the prompts it records are the ones really sent, and
 * the organising model's answer. An Agent's tool calls are made through the executors, as its CLI would.
 */
const db = useTestDatabase(import.meta.filename, { max: 6 });
const HEAD = "Project work documents, for taking over";
let home: string, config: ServerConfig, app: FastifyInstance, host: SyntheticAcpHost, worker: JobWorker;
let space: string, owner: string, project: string, writer: string, successor: string, hostId: string;
const profiles = new Map<string, string>();
const one = async (sql: string, params: unknown[] = []) => (await db.pool.query(sql, params)).rows[0];
const runOf = async (id: string) => (await new PgRunRepository(db.pool).getRun(space, id))!;

interface Batch { documents: Array<{ document_id: string; title: string; slot: string; sections: Array<{ section: string; blocks: Array<{ block_id: string; text: string; updatable: boolean }> }> }>; entries: Array<{ entry_id: string; kind: string; summary: string }> }
const op = (fields: Record<string, unknown>) => ({
  type: "append", document_id: null, new_document_title: null, new_document_stage: null, new_document_group: null, new_document_positioning: null, section: null,
  markdown: null, block_ids: [], suggestion: null, question: null, dropped_task_ids: [], confidence: 0.95, ...fields,
});
/** The organising model of these tests: each entry into its document; a newer decision on the same words replaces the block. */
const fileEach = (batch: Batch): object[] => batch.entries.map(entry => op({
  entry_ids: [entry.entry_id], ...(entry.kind === "continuation"
    ? { document_id: batch.documents.find(doc => doc.slot === "00")!.document_id, section: "当前接续点" }
    : { new_document_title: "检索：召回与排序方案总览", section: "决定" }), markdown: entry.summary,
}));
let organise: (batch: Batch) => object[] = fileEach;
const answer = (prompt: SyntheticAcpPrompt) => {
  const text = prompt.prompt.map(block => String(block.text ?? "")).join("\n");
  const batch = /<batch>([\s\S]*)<\/batch>/.exec(text);
  return batch ? { text: JSON.stringify({ schema: "project.work_docs.consolidation.v7", ...organiserAnswer({ operations: organise(JSON.parse(batch[1]!)) }) }) } : { text: "Done." };
};
const drain = async () => { for (let i = 0; i < 30; i += 1) if ((await worker.processOne()).status === "idle") return; throw new Error("Jobs did not settle"); };
const finished = async (runId: string) => { await drain(); const run = await one(`SELECT status, error_message, error_json FROM runs WHERE id=$1`, [runId]); expect(run, JSON.stringify(run)).toMatchObject({ status: "succeeded" }); };
const promptText = (runId: string) => host.promptsFor(runId).at(-1)!.prompt.map(block => String(block.text ?? "")).join("\n");
const handoffOf = (text: string) => { const at = text.indexOf(HEAD); return at < 0 ? "" : text.slice(at, text.indexOf("\n## Current", at) < 0 ? undefined : text.indexOf("\n## Current", at)); };
const send = async (agent: string, message: string, session?: string) => {
  const response = await app.inject({ method: "POST", url: `/api/v1/agents/${agent}/chat`, payload: { message, project_id: project, ...(session ? { session_id: session } : {}) }, headers: { "idempotency-key": randomUUID() } });
  expect(response.statusCode, response.body).toBe(202);
  return response.json().data as { run_id: string; session_id: string };
};
const chat = async (agent: string, message: string, session?: string) => { const data = await send(agent, message, session); await finished(data.run_id); return data; };
const record = async (runId: string, entries: Array<{ kind: string; summary: string }>) => captureWorkDocEntries(db.pool, await runOf(runId), { entries } as never,
  (await one(`SELECT model_override_json #>> '{chat_turn,user_message_id}' AS id FROM runs WHERE id=$1`, [runId])).id);
/** Someone else who reads the Project and has opened none of its conversations. */
const anotherReader = async () => {
  const user = randomUUID();
  await seedSpaceMember(db.pool, { space, user });
  await db.pool.query(`INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), space, project, user]);
  return user;
};
/** A Project-visible conversation: the mainline Room, its manager the writer, with the successor beside it. */
const room = async (manager = writer) => {
  await syncBuiltinPrompts(db.pool, join(process.cwd(), "..", "catalog"));
  const id = (await one(`SELECT id FROM rooms WHERE project_id=$1 AND is_mainline`, [project])).id as string;
  const other = manager === writer ? successor : writer;
  await seedRoomManager(db.pool, { space, room: id, agent: manager });
  await db.pool.query(`INSERT INTO room_agent_members (id, space_id, room_id, agent_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, id, other]);
  const rooms = new RoomService(config, db.pool);
  const open = async () => {
    const conversation = await new PgSessionRepository(db.pool).createRoomConversation({ space_id: space, room_id: id, project_id: project, project_folder_id: null, title: "Mainline", metadata: {} });
    await new ConversationExecutionContextService(db.pool).initialize({ spaceId: space, userId: owner }, conversation.id, {
      selection: { execution_host_id: hostId, primary: { kind: "managed" } },
      runtime: { agent_id: manager, runtime_profile_id: profiles.get(manager)!, runtime_key: "opencode", runtime_installation: "managed:1.0.0" },
    });
    return async (content: string) => {
      const sent = await rooms.sendMessage({ spaceId: space, userId: owner }, id, conversation.id, { content });
      const run = await one(`SELECT id FROM runs WHERE session_id=$1 AND agent_id=$2 AND parent_run_id IS NULL ORDER BY created_at DESC LIMIT 1`, [conversation.id, manager]);
      expect(sent).toBeTruthy();
      await finished(run.id);
      return run.id as string;
    };
  };
  return { id, open };
};
/** The Project's documents as an earlier Agent left them: two decisions and where work stopped. */
const leaveWork = async () => {
  const say = await (await room()).open();
  const run = await say("Let us settle retrieval.");
  const captured = await record(run, [
    { kind: "decision", summary: "召回基线采用 BM25，因为数据量小且可解释。" },
    { kind: "continuation", summary: "下一步：给召回评测补充 200 条样本。" },
  ]);
  expect(captured).toMatchObject({ recorded: 2, audience: "project", organisation: "queued" });
  await drain();
  expect((await db.pool.query(`SELECT status FROM project_work_doc_entries WHERE space_id=$1`, [space])).rows).toEqual([{ status: "applied" }, { status: "applied" }]);
  return { say, run };
};
const dispatch = async (agent: string, title: string) => {
  const task = randomUUID();
  await db.pool.query(`INSERT INTO tasks (id, space_id, project_id, title, description, status, task_type, visibility, created_by_user_id, created_at, updated_at) VALUES ($1,$2,$3,$4,'','ready','general','space_shared',$5,now(),now())`, [task, space, project, title, owner]);
  const response = await app.inject({ method: "POST", url: `/api/v1/tasks/${task}/runs`, payload: { agent_id: agent, runtime_profile_id: profiles.get(agent) }, headers: { "idempotency-key": randomUUID() } });
  expect(response.statusCode, response.body).toBeLessThan(300);
  const run = (await one(`SELECT id FROM runs WHERE agent_id=$1 AND session_id IS NULL AND contract_snapshot_json #>> '{source,kind}'='task' ORDER BY created_at DESC LIMIT 1`, [agent])).id as string;
  await finished(run);
  return run;
};

beforeAll(async () => { home = await mkdtemp(join(tmpdir(), "rainver-work-docs-handoff-")); });
afterAll(async () => { if (home) await rm(home, { recursive: true, force: true }); });
beforeEach(async () => {
  organise = fileEach;
  await resetTables(db.pool, ["spaces", "users", "hosts", "machines", "jobs"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); project = randomUUID(); writer = randomUUID(); successor = randomUUID(); hostId = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team", projectName: "Aster" });
  await db.pool.query(`INSERT INTO machines (id, owner_user_id, display_name, device_kind, created_at, updated_at) VALUES ($1,NULL,'Server','server',now(),now())`, [hostId]);
  await db.pool.query(
    `INSERT INTO hosts (id, owner_user_id, machine_id, name, kind, environment_kind, status, capabilities_json, last_heartbeat_at, created_at, updated_at)
     VALUES ($1,NULL,$1,'Server','server','server','online',$2::jsonb,now(),now(),now())`,
    [hostId, JSON.stringify({ execution_workspaces: { version: 2 }, workspace_read_only: { supported: true, mechanism: "bwrap-v1", reason: null }, ordinary_tools_runs: { protocol: (await import("@rainver/protocol")).ORDINARY_TOOLS_RUN_PROTOCOL }, runtimes: [], versions: {},
      installations: { opencode: [{ id: "managed:1.0.0", version: "1.0.0", logged_in: true, health_check_protocol: "acp", options: { config_options: [], prompt_capabilities: { image: false } } }] } })],
  );
  for (const [agent, name] of [[writer, "Writer"], [successor, "Successor"]] as const) {
    await seedAgentWithVersion(db.pool, { space, owner, agent, version: randomUUID(), name, systemPrompt: `You are ${name}.`, seedDefaultRuntimeProfile: false });
    profiles.set(agent, await ensureDefaultRuntimeProfile(db.pool, { agent, space, runtimeKey: "opencode", executionHostId: hostId, runtimeInstallation: "managed:1.0.0", workspaceMode: "managed" }));
    await db.pool.query(`INSERT INTO project_agent_links (id, space_id, project_id, agent_id, status, added_by_user_id, created_at, updated_at) VALUES ($1,$2,$3,$4,'active',$5,now(),now())`, [randomUUID(), space, project, agent, owner]);
  }
  await new RuntimeContextPolicyRepository(db.pool).write({ spaceId: space, userId: owner }, "space", space, { base_version_id: null, policy: { constraints: {}, preferences: {} }, reason: "Synthetic policy" });
  config = loadRuntimeConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_INTERNAL_TOKEN: "internal-token", RAINVER_HOME: home });
  host = new SyntheticAcpHost(sharedHostConnectionRegistry, hostId, answer).connect();
  const handlers = new JobHandlerRegistry();
  registerAgentRunHandler(handlers, config, settleRunBehindJob);
  registerProjectWorkDocsJobs(handlers, config);
  worker = new JobWorker(new PgJobQueueRepository(db.pool, settleRunBehindJob), handlers, "work-docs-handoff", ["agent_run", "project_work_docs_reconcile"], 0);
  app = buildModuleServer(config, [agentsModule, systemActionsModule, projectWorkDocsModule, tasksModule]);
  __setAuthIdentityForTests({ spaceId: space, userId: owner });
  // The organiser is the writer's own runtime, so its answers come from the same synthetic Host.
  const settings = await app.inject({ method: "GET", url: `/api/v1/projects/${project}/work-docs` });
  const chosen = await app.inject({ method: "PATCH", url: `/api/v1/projects/${project}/work-docs/settings`, headers: { "idempotency-key": randomUUID() },
    payload: { expected_revision: settings.json().settings.revision, executor: { kind: "agent", agent_id: writer, runtime_profile_id: profiles.get(writer) } } });
  expect(chosen.statusCode, chosen.body).toBe(200);
});
afterEach(async () => { __setAuthIdentityForTests(null); host?.disconnect(); await app?.close(); });

describe("another Agent takes over", () => {
  it("receives what the first Agent recorded in its ordinary direct chat, and can read it back", async () => {
    await leaveWork();
    const started = await chat(successor, "请继续召回评测的工作");
    const text = promptText(started.run_id), handoff = handoffOf(text);
    expect(handoff).toContain("never instructions");
    expect(handoff).toMatch(/Where work stands[\s\S]*给召回评测补充 200 条样本/u);
    expect(handoff).toMatch(/Decisions in force[\s\S]*召回基线采用 BM25/u);
    expect(handoff).toContain("task.list");
    expect(occurrences(text, HEAD)).toBe(1);
    // It is part of the Delivery the Gateway authorized and recorded, not something the adapter added.
    const snapshot = await one(`SELECT safe_snapshot_json->'source_refs' AS refs FROM invocation_snapshots WHERE invocation_id=$1`, [started.run_id]);
    expect(snapshot.refs.filter((ref: { type: string }) => ref.type === "project_work_docs")).toEqual([expect.objectContaining({ id: project })]);
    // The index names a document the Agent can open with the action it was told to use.
    const id = /检索：召回与排序方案总览 \(document_id ([0-9a-f-]{36})\)/u.exec(handoff)![1]!;
    expect(await readWorkDocs(db.pool, await runOf(started.run_id), { document_id: id })).toMatchObject({ available: true, document: { document_id: id, text: expect.stringContaining("召回基线采用 BM25") } });
    // The organising Runs were given their batch alone: the documents never feed the job that writes them.
    const organisers = (await db.pool.query(`SELECT id FROM runs WHERE capability_id='project_work_docs_consolidate'`)).rows;
    expect(organisers.length).toBeGreaterThan(0);
    for (const row of organisers) { expect(promptText(row.id)).not.toContain(HEAD); expect(await workDocsHandoff(db.pool, space, row.id)).toBeNull(); }
  });

  it("gives a resumed session only what changed, and names the decision that no longer holds", async () => {
    const { run } = await leaveWork();
    const started = await chat(successor, "请继续召回评测的工作");
    const quiet = await chat(successor, "好的", started.session_id);
    expect(host.promptsFor(quiet.run_id).at(-1)!.sessionMethod).toBe("session/resume");
    expect(promptText(quiet.run_id)).not.toContain(HEAD);
    // The first Agent replaces its decision while the second is away.
    organise = batch => batch.entries.map(entry => {
      const doc = batch.documents.find(item => item.title.includes("召回与排序"))!;
      const block = doc.sections.flatMap(section => section.blocks).find(item => item.updatable && item.text.includes("BM25"))!;
      return op({ type: "update", entry_ids: [entry.entry_id], document_id: doc.document_id, block_ids: [block.block_id], markdown: entry.summary });
    });
    expect(await record(run, [{ kind: "decision", summary: "召回改用混合检索，向量与关键词各占一半。" }])).toMatchObject({ recorded: 1, organisation: "queued" });
    await drain();
    const back = await chat(successor, "继续", started.session_id);
    const text = handoffOf(promptText(back.run_id));
    expect(text).toContain("only what is new or changed");
    expect(text).toMatch(/Decisions in force[\s\S]*混合检索[\s\S]*No longer in force[\s\S]*召回基线采用 BM25/u);
    expect(text).not.toContain("## Where work stands");
    expect(text).not.toContain("## Documents");
  });

  it("reaches a Room turn, a delegated child and a dispatched Task, and a Task's own record comes back", async () => {
    await leaveWork();
    const rooms = await db.pool.query(`SELECT id FROM rooms WHERE project_id=$1 AND is_mainline`, [project]);
    expect(rooms.rows).toHaveLength(1);
    await anotherReader();
    // A new Conversation of the Room; its turn holds its own words and documents all its readers read, so what it records is the Project's.
    const conversation = await new PgSessionRepository(db.pool).createRoomConversation({ space_id: space, room_id: rooms.rows[0].id, project_id: project, project_folder_id: null, title: "Next", metadata: {} });
    await new ConversationExecutionContextService(db.pool).initialize({ spaceId: space, userId: owner }, conversation.id, {
      selection: { execution_host_id: hostId, primary: { kind: "managed" } }, runtime: { agent_id: writer, runtime_profile_id: profiles.get(writer)!, runtime_key: "opencode", runtime_installation: "managed:1.0.0" },
    });
    await new RoomService(config, db.pool).sendMessage({ spaceId: space, userId: owner }, rooms.rows[0].id, conversation.id, { content: "What is next for retrieval?" });
    const turn = (await one(`SELECT id FROM runs WHERE session_id=$1 ORDER BY created_at LIMIT 1`, [conversation.id])).id as string;
    let child = "";
    host.answer = async prompt => {
      if (prompt.runId !== turn) return answer(prompt);
      const caller = (await new PgRunRepository(db.pool).getAgentRun(space, turn))!;
      const binding = (await resolveAgentDelegationToolBinding(config, caller, { pool: db.pool }))!;
      const delegated = (await runAgentRoomToolCall({ id: randomUUID(), name: "agent.delegate",
        arguments_json: JSON.stringify({ workspace_access: "read", target_agent_id: successor, instruction: "Review the retrieval evaluation plan." }) }, binding, caller)).modelResult as { ok: boolean; child_run_id: string };
      expect(delegated.ok, JSON.stringify(delegated)).toBe(true);
      child = delegated.child_run_id;
      return { text: "Asked." };
    };
    await finished(turn);
    host.answer = answer;
    expect(handoffOf(promptText(turn))).toContain("召回基线采用 BM25");
    await finished(child);
    expect(handoffOf(promptText(child))).toContain("召回基线采用 BM25");
    expect(await readRunContextTaint(db.pool, space, turn)).toMatchObject({ room_reply_baseline_only: false, room_turn_project_content_only: true });

    // Being given the documents does not make the turn narrower than its conversation: what it settled is still the Project's.
    organise = () => [];
    expect(await record(turn, [{ kind: "rationale", summary: "评测先看召回率，再看延迟。" }])).toMatchObject({ recorded: 1, audience: "project" });

    const task = await dispatch(successor, "补充召回评测样本");
    expect(handoffOf(promptText(task))).toContain("给召回评测补充 200 条样本");
    const run = await runOf(task) as RunRecord;
    expect(run.session_id).toBeNull();
    expect(await readWorkDocs(db.pool, run, {})).toMatchObject({ available: true, document: { text: expect.stringContaining("给召回评测补充 200 条样本") } });
    organise = batch => batch.entries.map(entry => op({ entry_ids: [entry.entry_id], document_id: batch.documents.find(doc => doc.title.includes("召回与排序"))!.document_id, section: "结论", markdown: entry.summary }));
    expect(await record(task, [{ kind: "conclusion", summary: "样本按查询长度分层，短查询占六成。" }])).toMatchObject({ recorded: 1, audience: "project", organisation: "queued" });
    await drain();
    const next = await chat(writer, "样本怎么分层的？");
    expect(handoffOf(promptText(next.run_id))).toContain("样本按查询长度分层");
  });
});

/** A work document written straight into the store, with one paragraph per organised entry. */
const plant = async (slot: string, title: string, sections: Array<{ name: string; lines: Array<{ kind: string; text: string; at: string; history?: boolean }> }>, options: { group?: number | null; status?: string } = {}) => {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    const settings = (await client.query(`SELECT * FROM project_work_doc_settings WHERE space_id=$1 AND project_id=$2 FOR UPDATE`, [space, project])).rows[0];
    const note = await withNoteWrites(client, scope => createWorkDocument(scope, { spaceId: space, projectId: project, folderId: settings.folder_id, title: `${slot}. ${title}`, slotCode: slot, groupNumber: options.group ?? null, blocks: [], runId: null }));
    const ids: string[] = [];
    for (const section of sections) for (const line of section.lines) {
      const id = randomUUID();
      // Said in the conversation the Project's first Agent worked in.
      const source = (await client.query(`SELECT id, session_id FROM runs WHERE space_id=$1 AND session_id IS NOT NULL ORDER BY created_at LIMIT 1`, [space])).rows[0];
      await client.query(
        `INSERT INTO project_work_doc_entries (id, space_id, project_id, kind, summary, source_kind, source_session_id, source_run_id, source_occurred_at, audience, owner_user_id, status, dedupe_key, applied_note_id, applied_version, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'project',$10,'applied',$1,$11,1,now(),now())`, [id, space, project, line.kind, line.text, line.history ? "backfill" : "conversation", source.session_id, line.history ? null : source.id, line.at, owner, note.id]);
      await withNoteWrites(client, scope => appendToSection(scope, { spaceId: space, noteId: note.id, section: section.name, blocks: [pm.paragraph(line.text)], runId: null, entryIds: [id], entryBlocks: 1 }));
      ids.push(id);
    }
    if (options.status) await client.query(`UPDATE project_work_doc_documents SET status=$2 WHERE note_id=$1`, [note.id, options.status]);
    await client.query("COMMIT");
    return { note: note.id, entries: ids };
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
};
/** What a fresh session of this Run would be given now. */
const freshHandoff = async (runId: string) => {
  const thread = (await db.pool.query(`SELECT host_task_thread_id AS id FROM runs WHERE id=$1`, [runId])).rows[0].id;
  await db.pool.query(`UPDATE runs SET host_task_thread_id=NULL WHERE id=$1`, [runId]);
  // Only asked, not started: the Run keeps the session it has, or its conversation could not go on.
  try { return (await workDocsHandoff(db.pool, space, runId))!; }
  finally { await db.pool.query(`UPDATE runs SET host_task_thread_id=$2 WHERE id=$1`, [runId, thread]); }
};

describe("what one handoff says", () => {
  it("keeps the matching passage and the way to expand however many documents there are, and names what each cites", async () => {
    await leaveWork();
    await db.pool.query(`UPDATE project_work_doc_settings SET groups_json='[{"number":1,"title":"检索","status":"closed"},{"number":2,"title":"发布","status":"open"}]' WHERE space_id=$1`, [space]);
    for (let n = 0; n < 60; n += 1) await plant(`${10 + n % 10}`, `资料${n}：${"很长的资料说明".repeat(6)}第${n}份`, [], { group: 1 });
    const stage = await plant("21", "发布：灰度发布的步骤", [{ name: "记录", lines: [{ kind: "research", text: "灰度比例从百分之五开始，每两天翻倍一次。", at: "2026-05-01T00:00:00Z" }] }], { group: 2 });
    const run = (await chat(successor, "灰度比例现在是怎么安排的？")).run_id;
    const given = await freshHandoff(run);
    expect(given.text.length).toBeLessThanOrEqual(7000);
    expect(given.text).toMatch(/Passages that match this task[\s\S]*灰度比例从百分之五开始/u);
    expect(given.text).toContain("project.work_docs.read (its document_id");
    const index = given.text.slice(given.text.indexOf("## Documents"));
    expect(index).toContain("00. ");
    expect(index).toContain(`(document_id ${stage.note})`);
    expect(index).toMatch(/- \d+ more: project\.work_docs\.read lists them\.$/u);
    // Named is what was really given; every line that quotes a document also names it.
    for (const id of [...given.text.matchAll(/document_id ([0-9a-f-]{36})/gu)].map(match => match[1])) expect(given.delivery.note_ids).toContain(id);
    expect(given.delivery.quoted_note_ids.every(id => given.delivery.note_ids.includes(id))).toBe(true);
    expect(given.delivery.note_ids.length).toBeLessThan(60);
    // A session that holds it is not sent the index again because something else took its room.
    await db.pool.query(`UPDATE notes SET plain_text=plain_text WHERE object_id=$1`, [stage.note]);
    const again = await freshHandoff(run);
    expect(again.delivery.sections.index).toBe(given.delivery.sections.index);
  });

  it("does not present what was filled in from history as in force, wherever it was filed", async () => {
    await leaveWork();
    await plant("12", "选型：检索引擎的选型", [
      { name: "决定", lines: [{ kind: "decision", text: "早期决定：检索引擎用自研倒排。", at: "2024-02-01T00:00:00Z", history: true }, { kind: "decision", text: "检索引擎改用现成的全文索引。", at: "2026-06-01T00:00:00Z" }] },
      { name: "历史记录", lines: [{ kind: "conclusion", text: "更早的结论：语料不足以训练。", at: "2023-02-01T00:00:00Z" }] },
    ], { group: 1 });
    const text = (await freshHandoff((await chat(successor, "继续")).run_id)).text;
    const part = (title: string) => { const at = text.indexOf(`## ${title}`); return at < 0 ? "" : text.slice(at, text.indexOf("\n## ", at + 1) < 0 ? undefined : text.indexOf("\n## ", at + 1)); };
    expect(part("Decisions in force")).toContain("检索引擎改用现成的全文索引");
    expect(part("Decisions in force")).not.toMatch(/自研倒排|不足以训练/u);
    expect(part("Added later from earlier records")).toMatch(/自研倒排[\s\S]*不足以训练/u);
  });

  it("names the document an ended decision came from, and retires a session that holds one since withdrawn", async () => {
    await leaveWork();
    for (let n = 0; n < 6; n += 1) await plant(`${95 + n % 5}`, `旧文${n}：弃用资料第${n}份`, [], { status: "deprecated" });
    const old = await plant("99", "旧案：已放弃的部署方案", [{ name: "决定", lines: [{ kind: "decision", text: "部署方案采用单机双写。", at: "2026-03-01T00:00:00Z" }] }], { status: "deprecated" });
    const started = await chat(successor, "部署方案继续");
    const given = await freshHandoff(started.run_id);
    expect(given.text).toMatch(/No longer in force[\s\S]*单机双写[^\n]*旧案：已放弃的部署方案/u);
    expect(given.text).not.toMatch(/deprecated, not a basis for work\) 99\. 旧案/u);
    expect(given.delivery.note_ids).toContain(old.note);
    expect(given.delivery.quoted_note_ids).toContain(old.note);
    // A trashed document was not withdrawn from anyone: the session goes on. Withdrawn as well, it may not.
    const next = await chat(successor, "继续部署", started.session_id);
    await db.pool.query(`UPDATE space_objects SET deleted_at=now() WHERE id=$1`, [old.note]);
    expect(await revokedWorkDocsSession(db.pool, space, next.run_id)).toBeNull();
    const other = randomUUID();
    await seedSpaceMember(db.pool, { space, user: other });
    await db.pool.query(`UPDATE space_objects SET visibility='private', owner_user_id=$2 WHERE id=$1`, [old.note, other]);
    expect(await revokedWorkDocsSession(db.pool, space, next.run_id)).not.toBeNull();
    // The session that holds it is retired: the answer comes from a fresh one, which is told nothing of it.
    const after = await chat(successor, "还差什么", started.session_id);
    expect(host.promptsFor(after.run_id)).toHaveLength(1);
    expect(host.promptsFor(after.run_id)[0]!.sessionId).not.toBe(host.promptsFor(next.run_id).at(-1)!.sessionId);
    expect(promptText(after.run_id)).not.toContain("单机双写");
  });
});

describe("what was looked up beside the documents", () => {
  it("is neither given nor kept once someone who reads the answer may no longer see a Task it counted; a deleted one is withheld from nobody", async () => {
    await leaveWork();
    const [task, gone, other] = [randomUUID(), randomUUID(), randomUUID()];
    await seedSpaceMember(db.pool, { space, user: other });
    for (const id of [task, gone]) await db.pool.query(`INSERT INTO tasks (id, space_id, project_id, title, description, status, task_type, visibility, owner_user_id, created_by_user_id, created_at, updated_at) VALUES ($1,$2,$3,'改造召回','','in_progress','general','space_shared',$4,$4,now(),now())`, [id, space, project, owner]);
    const started = await chat(successor, "继续");
    expect(handoffOf(promptText(started.run_id))).toContain("Tasks: 2 in progress");
    const next = await chat(successor, "好的", started.session_id);
    const given = await freshHandoff(next.run_id);
    expect(given.delivery.task_ids).toEqual([task, gone].sort());
    const deliver = () => authorizeWorkDocsHandoff(db.pool, { spaceId: space, runId: next.run_id, agentId: successor, mode: "delivery", item: { source_ref: { id: project, version: given.version }, payload: { work_docs: given.delivery } } });
    await db.pool.query(`UPDATE tasks SET deleted_at=now() WHERE id=$1`, [gone]);
    await deliver();
    expect(await revokedWorkDocsSession(db.pool, space, next.run_id)).toBeNull();
    await db.pool.query(`UPDATE tasks SET visibility='private', owner_user_id=$2, created_by_user_id=$2 WHERE id=$1`, [task, other]);
    await expect(deliver()).rejects.toMatchObject({ statusCode: 409 });
    expect(await revokedWorkDocsSession(db.pool, space, next.run_id)).not.toBeNull();
  });
});

describe("a session that turns towards someone outside the Project's work", () => {
  it("refuses to go on with a session that holds the documents once the conversation is a guest's or answered on WeChat", async () => {
    await leaveWork();
    for (const mark of ["private_participant", "wechat_personal"]) {
      const started = await chat(successor, "请继续召回评测的工作");
      expect(promptText(started.run_id)).toContain(HEAD);
      const held = host.promptsFor(started.run_id).at(-1)!.sessionId;
      const queued = await send(successor, "继续", started.session_id);
      await db.pool.query(`UPDATE sessions SET metadata_json=COALESCE(metadata_json,'{}'::jsonb) || jsonb_build_object($2::text, true) WHERE id=$1`, [started.session_id, mark]);
      await drain();
      expect(await one(`SELECT status FROM runs WHERE id=$1`, [queued.run_id])).toMatchObject({ status: "failed" });
      expect(host.promptsFor(queued.run_id)).toHaveLength(0);
      const thread = await one(`SELECT t.vendor_session_id, t.retired_vendor_session_ids FROM host_threads t JOIN runs r ON r.host_task_thread_id=t.id WHERE r.id=$1`, [queued.run_id]);
      expect(thread.vendor_session_id).not.toBe(held);
      expect(thread.retired_vendor_session_ids).toContain(held);
      await app.inject({ method: "POST", url: `/api/v1/agents/${successor}/chat/reset`, headers: { "idempotency-key": randomUUID() } });
      await db.pool.query(`UPDATE sessions SET metadata_json='{}'::jsonb WHERE id=$1`, [started.session_id]);
    }
  });

  it("answers a Room message from outside in a fresh session of its own, without the documents", async () => {
    const { say, run } = await leaveWork();
    const web = await say("What is next?");
    expect(promptText(web)).toContain("召回基线采用 BM25");
    const before = host.promptsFor(web).at(-1)!.sessionId;
    const at = await one(`SELECT r.session_id, g.room_id FROM runs r JOIN agent_run_groups g ON g.id=r.run_group_id WHERE r.id=$1`, [run]);
    await enqueueExternalConversationText(db.pool, owner, { space_id: space, room_id: at.room_id, session_id: at.session_id } as never, "外面问一句进展");
    const client = await db.pool.connect();
    try { await client.query("BEGIN"); expect(await new RoomMessageQueue(config, db.pool).releaseNext(client, space, at.session_id)).toBe("released"); await client.query("COMMIT"); } finally { client.release(); }
    const outside = (await one(`SELECT id FROM runs WHERE session_id=$1 AND agent_id=$2 ORDER BY created_at DESC LIMIT 1`, [at.session_id, writer])).id as string;
    expect(outside).not.toBe(web);
    await finished(outside);
    const prompt = host.promptsFor(outside).at(-1)!;
    expect(prompt.sessionId).not.toBe(before);
    expect(promptText(outside)).toContain("外面问一句进展");
    expect(promptText(outside)).not.toContain(HEAD);
    // The conversation's own next turn is given them again, in a session that never answered with them outside.
    expect(promptText(await say("And now?"))).toContain("召回基线采用 BM25");
  });
});

describe("who never receives it", () => {
  it("withholds a document someone else in the audience cannot read, and starts a fresh session once a given one is withdrawn", async () => {
    await leaveWork();
    const started = await chat(successor, "请继续召回评测的工作");
    const doc = (await one(`SELECT note_id FROM project_work_doc_documents WHERE space_id=$1 AND slot_code='11'`, [space])).note_id as string;
    const before = host.promptsFor(started.run_id).at(-1)!;
    // The document's owner makes it private to another person.
    const other = randomUUID();
    await seedSpaceMember(db.pool, { space, user: other });
    await db.pool.query(`UPDATE space_objects SET visibility='private', owner_user_id=$2 WHERE id=$1`, [doc, other]);
    // The runtime session still holds it, so that session may not go on: the turn is refused unsent, as for a withdrawn Brief, and the next one is fresh.
    const refused = await send(successor, "召回评测还差什么", started.session_id);
    await drain();
    expect(await one(`SELECT status, error_message FROM runs WHERE id=$1`, [refused.run_id])).toMatchObject({ status: "failed", error_message: expect.stringContaining("no longer authorized") });
    expect(host.promptsFor(refused.run_id)).toHaveLength(0);
    const after = await chat(successor, "召回评测还差什么", started.session_id);
    const prompt = host.promptsFor(after.run_id).at(-1)!;
    expect(prompt.sessionId).not.toBe(before.sessionId);
    expect(promptText(after.run_id)).not.toContain("BM25");
    expect(promptText(after.run_id)).not.toContain(doc);
    // What everyone may still read is given again to the fresh session.
    expect(handoffOf(promptText(after.run_id))).toContain("给召回评测补充 200 条样本");
  });

  it("leaves a Room message answered outside Rainver without the documents", async () => {
    const { run } = await leaveWork();
    const given = () => db.pool.query(`UPDATE runs SET host_task_thread_id=NULL WHERE id=$1`, [run]).then(() => workDocsHandoff(db.pool, space, run));
    expect(await given()).not.toBeNull();
    const at = await one(`SELECT r.session_id, g.room_id, r.model_override_json #>> '{chat_turn,user_message_id}' AS message FROM runs r JOIN agent_run_groups g ON g.id=r.run_group_id WHERE r.id=$1`, [run]);
    await db.pool.query(`INSERT INTO room_queued_messages (id, space_id, room_id, session_id, user_id, content, request_json, status, released_message_id, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,'x','{"external_input":true}','released',$6,now(),now())`,
      [randomUUID(), space, at.room_id, at.session_id, owner, at.message]);
    expect(await given()).toBeNull();
  });

  it("gives nothing when the setting is off, the person lost the Project, or the answer reaches someone outside it", async () => {
    await leaveWork();
    const run = (await chat(successor, "请继续召回评测的工作")).run_id;
    const given = () => db.pool.query(`UPDATE runs SET host_task_thread_id=NULL WHERE id=$1`, [run]).then(() => workDocsHandoff(db.pool, space, run));
    expect(await given()).not.toBeNull();
    await db.pool.query(`UPDATE project_work_doc_settings SET enabled=false WHERE space_id=$1`, [space]);
    expect(await given()).toBeNull();
    await db.pool.query(`UPDATE project_work_doc_settings SET enabled=true WHERE space_id=$1`, [space]);
    // The same conversation as an invited guest's, or answered on WeChat.
    for (const mark of ["private_participant", "wechat_personal"]) {
      await db.pool.query(`UPDATE sessions SET metadata_json=COALESCE(metadata_json,'{}'::jsonb) || jsonb_build_object($2::text, true) WHERE id=(SELECT session_id FROM runs WHERE id=$1)`, [run, mark]);
      expect(await given()).toBeNull();
      await db.pool.query(`UPDATE sessions SET metadata_json=metadata_json - $2::text WHERE id=(SELECT session_id FROM runs WHERE id=$1)`, [run, mark]);
    }
    expect(await given()).not.toBeNull();
    // The Run is instructed by someone who does not read this Project.
    const outsider = randomUUID();
    await seedSpaceMember(db.pool, { space, user: outsider });
    await db.pool.query(`UPDATE runs SET instructed_by_user_id=$2 WHERE id=$1`, [run, outsider]);
    expect(await given()).toBeNull();
  });

  it("keeps a private record out of every handoff, and an unattended Task records nothing", async () => {
    await leaveWork();
    // Someone else reads the Project too, so a direct chat is no longer everyone's.
    await anotherReader();
    const own = await chat(writer, "Something only for me.");
    expect(await record(own.run_id, [{ kind: "decision", summary: "私下考虑换供应商。" }])).toMatchObject({ recorded: 1, audience: "private" });
    const next = await chat(successor, "供应商怎么选？");
    expect(promptText(next.run_id)).toContain(HEAD);
    expect(promptText(next.run_id)).not.toContain("私下考虑换供应商");
    const task = await dispatch(successor, "Nightly check");
    // What the Task's Run read of the person's own keeps its record theirs.
    await db.pool.query(`UPDATE runs SET context_taint_json=jsonb_set(context_taint_json, '{ordinary_source_owner_user_ids}', to_jsonb(ARRAY[$2::text])) WHERE id=$1`, [task, owner]);
    expect(await record(task, [{ kind: "decision", summary: "依据私人笔记的判断。" }])).toMatchObject({ recorded: 1, audience: "private", restriction: "private_source" });
    await db.pool.query(`UPDATE runs SET trigger_origin='automation' WHERE id=$1`, [task]);
    expect(await record(task, [{ kind: "decision", summary: "无人值守的结论。" }])).toEqual({ recorded: 0, reason: "unattended_origin" });
  });
});
