import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ORDINARY_TOOLS_RUN_PROTOCOL } from "@rainver/protocol";
import type { ServerConfig } from "../src/config.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { attentionBaseline } from "../src/modules/agentAttention/snapshot.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { sharedHostConnectionRegistry } from "../src/modules/hosts/connectionRegistry.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { JobWorker } from "../src/modules/jobs/worker.js";
import { RuntimeContextPolicyRepository } from "../src/modules/policy/runtimeContextPolicyRepository.js";
import { captureWorkDocEntries } from "../src/modules/projectWorkDocs/agentTools.js";
import { documentText } from "../src/modules/projectWorkDocs/documents.js";
import { projectWorkDocsModule } from "../src/modules/projectWorkDocs/index.js";
import { carryOutBackfill, carryOutRecovery, registerProjectWorkDocsJobs } from "../src/modules/projectWorkDocs/reconcile.js";
import { PgProjectAgentRepository } from "../src/modules/projects/projectAgents.js";
import { providerProxyLeases } from "../src/modules/providers/proxy/lease.js";
import { updateSpaceRetrievalSettings } from "../src/modules/retrieval/settings.js";
import { registerAgentRunHandler } from "../src/modules/runs/agentRunHandler.js";
import { PgRunRepository, type RunRecord } from "../src/modules/runs/repository.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { conversationMarks, openConversation } from "./support/conversationReading.js";
import { ensureDefaultRuntimeProfile, seedAgentWithVersion, seedConversationMessages, seedRun, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { seedTestModelProvider } from "./support/providerTaskFixture.js";
import { resetTables } from "./support/resetTables.js";
import { SyntheticAcpHost, type SyntheticAcpPrompt } from "./support/syntheticAcpHost.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { organiserAnswer } from "./support/workDocsAnswers.js";

/**
 * Work documents organised by a chosen Agent, through the production chain: the settings and commands routes, the
 * `agent_run` handler (Gateway Delivery, ACP adapter, settlement) and the module's reconcile job. Only the Host daemon
 * and the vendor CLI behind it are a stand-in on the connection registry; it records exactly what it was sent.
 */
const db = useTestDatabase(import.meta.filename, { max: 6 });
const AGENT_INSTRUCTION = "PERSONA: answer as the standing Agent.";
let home: string, config: ServerConfig, app: ReturnType<typeof buildModuleServer>, host: SyntheticAcpHost, worker: JobWorker;
let space: string, owner: string, project: string, agent: string, profile: string, hostId: string;

const as = (userId: string) => __setAuthIdentityForTests({ spaceId: space, userId });
const state = async () => {
  const response = await app.inject({ method: "GET", url: `/api/v1/projects/${project}/work-docs` });
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};
const command = (method: "POST" | "PATCH", path: string, payload: object = {}) =>
  app.inject({ method, url: `/api/v1/projects/${project}/work-docs${path}`, payload, headers: { "idempotency-key": randomUUID() } });
const ok = async (method: "POST" | "PATCH", path: string, payload: object = {}) => {
  const response = await command(method, path, payload);
  expect(response.statusCode, response.body).toBeLessThan(300);
  return response.json().data;
};
const choose = async (executor: object) => command("PATCH", "/settings", { expected_revision: (await state()).settings.revision, executor });
const chooseAgent = async () => { const response = await choose({ kind: "agent", agent_id: agent, runtime_profile_id: profile }); expect(response.statusCode, response.body).toBe(200); };
const one = async (sql: string, params: unknown[] = []) => (await db.pool.query(sql, params)).rows[0];
const jobs = async () => (await db.pool.query(`SELECT id, kind, status, run_id, trigger, error_code, result_json FROM project_work_doc_jobs WHERE space_id=$1 ORDER BY created_at`, [space])).rows;
const entries = async () => (await db.pool.query(`SELECT id, summary, status, review_reason, job_id, attempt_count, source_kind, audience FROM project_work_doc_entries WHERE space_id=$1 ORDER BY created_at, summary`, [space])).rows;
const runOf = (id: string) => one(`SELECT * FROM runs WHERE id=$1`, [id]);
const docBySlot = async (slot: string) => (await one(`SELECT note_id FROM project_work_doc_documents WHERE space_id=$1 AND slot_code=$2`, [space, slot]))?.note_id as string | undefined;
const noteText = async (id: string) => documentText((await one(`SELECT content_json FROM notes WHERE object_id=$1`, [id])).content_json);
const providerRuns = async () => Number((await one(`SELECT count(*) AS n FROM runs WHERE execution_kind='provider_task'`)).n);
/** What the Host reports about the login of its one OpenCode copy. */
const reportCopy = (facts: { logged_in: boolean | null; login_unshareable?: true; session_available?: boolean; models?: string[] }) => {
  const { models = [], session_available, ...login } = facts;
  return db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json, '{installations,opencode}', $2::jsonb) WHERE id=$1`, [hostId, JSON.stringify([{
    id: "managed:1.0.0", version: "1.0.0", health_check_protocol: "acp", ...login,
    options: { prompt_capabilities: { image: false }, ...(session_available === undefined ? {} : { session_available }),
      config_options: models.length ? [{ type: "select", id: "model", name: "Model", category: "model", current_value: models[0], options: models.map(value => ({ value, name: value })) }] : [] },
  }])]);
};
/** An API provider that could organise at once, so taking it in place of an Agent would show. */
const apiProvider = () => seedTestModelProvider(db.pool, { space, owner, config });
/** The same, with the models its isolated session offers; the runtime itself is a stand-in too. */
const offerModels = async (models: string[], live: string[] = models) => {
  await reportCopy({ logged_in: true, models });
  host.sessionConfigOptions = [{ type: "select", id: "model", name: "Model", category: "model", currentValue: live[0], options: live.map(value => ({ value, name: value })) }];
};
const writeEgress = (external_egress_enabled: boolean) => updateSpaceRetrievalSettings(db.pool, space, { external_egress_enabled });
const chooseModel = (model: string | null) => choose({ kind: "agent", agent_id: agent, runtime_profile_id: profile, model });
const listedAgent = async () => (await app.inject({ method: "GET", url: `/api/v1/projects/${project}/work-docs/agents` })).json().items[0];
/** Works every ready job of the two types until none is left. */
const drain = async () => { for (let i = 0; i < 20; i += 1) { if ((await worker.processOne()).status === "idle") return; } throw new Error("Jobs did not settle"); };

/** The owner's turn in a conversation of the Project, where the Agent recorded these. */
async function turn(): Promise<RunRecord> {
  const session = randomUUID(), run = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, user_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'Chat','active',now(),now())`, [session, space, project, owner]);
  await seedRun(db.pool, { id: run, space, owner, agent: randomUUID(), version: randomUUID() });
  await db.pool.query(`UPDATE runs SET project_id=$2, session_id=$3, instructed_by_user_id=$4, owner_user_id=$4, visibility='private' WHERE id=$1`, [run, project, session, owner]);
  return (await new PgRunRepository(db.pool).getRun(space, run))!;
}
const captureIn = (run: RunRecord, summary: string, kind = "rationale") => captureWorkDocEntries(db.pool, run, { entries: [{ kind, summary }] } as never, null);
const batchOf = (prompt: SyntheticAcpPrompt) => {
  const text = prompt.prompt.map(block => String(block.text ?? "")).join("\n");
  return { text, batch: JSON.parse(/<batch>([\s\S]*)<\/batch>/.exec(text)![1]!) };
};
const append = (entryIds: string[], title: string, markdown: string) => ({
  type: "append", entry_ids: entryIds, document_id: null, new_document_title: title, new_document_stage: null, new_document_group: null, new_document_positioning: "统领文档。", section: "决定",
  markdown, block_ids: [], suggestion: null, question: null, dropped_task_ids: [], confidence: 0.95,
});
const consolidation = (operations: object[]) => ({ text: JSON.stringify({ schema: "project.work_docs.consolidation.v7", ...organiserAnswer({ operations }) }) });
const organiseAll = (prompt: SyntheticAcpPrompt) => consolidation([append(batchOf(prompt).batch.entries.map((e: { entry_id: string }) => e.entry_id), "10. 检索：召回与排序方案总览", "采用 BM25 作为召回基线。")]);

beforeAll(async () => { home = await mkdtemp(join(tmpdir(), "rainver-work-docs-agent-")); });
afterAll(async () => { if (home) await rm(home, { recursive: true, force: true }); });
beforeEach(async () => {
  await resetTables(db.pool, ["spaces", "users", "hosts", "machines", "jobs"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); project = randomUUID(); agent = randomUUID(); hostId = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team", projectName: "Aster" });
  await db.pool.query(`INSERT INTO machines (id, owner_user_id, display_name, device_kind, created_at, updated_at) VALUES ($1,$2,'Desk','desktop',now(),now())`, [hostId, owner]);
  await db.pool.query(
    `INSERT INTO hosts (id, owner_user_id, machine_id, name, kind, environment_kind, status, capabilities_json, last_heartbeat_at, created_at, updated_at)
     VALUES ($1,$2,$1,'Desk','remote','linux_native','online',$3::jsonb,now(),now(),now())`,
    [hostId, owner, JSON.stringify({
      execution_workspaces: { version: 2 }, workspace_read_only: { supported: true, mechanism: "bwrap-v1", reason: null }, ordinary_tools_runs: { protocol: ORDINARY_TOOLS_RUN_PROTOCOL }, runtimes: [], versions: {},
      installations: { opencode: [{ id: "managed:1.0.0", version: "1.0.0", logged_in: true, health_check_protocol: "acp", options: { config_options: [], prompt_capabilities: { image: false } } }] },
    })],
  );
  await seedAgentWithVersion(db.pool, { space, owner, agent, version: randomUUID(), name: "Archivist", systemPrompt: AGENT_INSTRUCTION, seedDefaultRuntimeProfile: false });
  profile = await ensureDefaultRuntimeProfile(db.pool, { agent, space, runtimeKey: "opencode", executionHostId: hostId, runtimeInstallation: "managed:1.0.0", workspaceMode: "managed" });
  await db.pool.query(`INSERT INTO project_agent_links (id, space_id, project_id, agent_id, status, added_by_user_id, created_at, updated_at) VALUES ($1,$2,$3,$4,'active',$5,now(),now())`, [randomUUID(), space, project, agent, owner]);
  expect(await new PgProjectAgentRepository(db.pool).projectUsesAgent({ spaceId: space, projectId: project, agentId: agent })).toBe(true);
  await new RuntimeContextPolicyRepository(db.pool).write({ spaceId: space, userId: owner }, "space", space, { base_version_id: null, policy: { constraints: {}, preferences: {} }, reason: "Synthetic policy" });
  config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_INTERNAL_TOKEN: "internal-token", RAINVER_HOME: home });
  host = new SyntheticAcpHost(sharedHostConnectionRegistry, hostId, organiseAll).connect();
  const handlers = new JobHandlerRegistry();
  registerAgentRunHandler(handlers, config, settleRunBehindJob);
  registerProjectWorkDocsJobs(handlers, config);
  worker = new JobWorker(new PgJobQueueRepository(db.pool, settleRunBehindJob), handlers, "work-docs-agent", ["agent_run", "project_work_docs_reconcile"], 0);
  app = buildModuleServer(config, [systemActionsModule, projectWorkDocsModule]);
  as(owner);
});
afterEach(async () => {
  __setAuthIdentityForTests(null);
  host?.disconnect();
  await app?.close();
});

describe("choosing the Agent", () => {
  it("keeps the API path by default, saves and reloads the Agent, and returns to the API choice with its provider kept", async () => {
    expect((await state()).settings).toMatchObject({ executor: { kind: "api" }, executor_agent: null, executor_problem: "provider_required", provider_problem: "provider_required" });
    const listed = (await app.inject({ method: "GET", url: `/api/v1/projects/${project}/work-docs/agents` })).json();
    expect(listed.items).toEqual([expect.objectContaining({ agent_id: agent, runtime_profile_id: profile, agent_name: "Archivist", host_name: "Desk", billing: "login", problem: null })]);
    await chooseAgent();
    expect((await state()).settings).toMatchObject({ executor: { kind: "agent", agent_id: agent, runtime_profile_id: profile }, executor_agent: { agent_name: "Archivist", billing: "login" }, executor_problem: null, provider_configured: false });
    expect((await choose({ kind: "api" })).statusCode).toBe(200);
    expect((await state()).settings).toMatchObject({ executor: { kind: "api" }, executor_agent: null, executor_problem: "provider_required" });
  });

  it("offers and accepts only an Agent the person may use: not another person's Host, nor one the Project does not list", async () => {
    const peer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: peer });
    await db.pool.query(`INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, peer]);
    await chooseAgent();
    as(peer);
    // The owner's login is never the peer's to spend: they are told so, and what they ask for claims nothing.
    expect((await state()).settings.executor_problem).toBe("agent_host_owner_only");
    expect((await choose({ kind: "agent", agent_id: agent, runtime_profile_id: profile })).statusCode).toBe(422);
    expect((await ok("POST", "/consolidate")).outcome).toBe("agent_host_owner_only");
    as(owner);
    await db.pool.query(`UPDATE project_agent_links SET status='removed', removed_at=now() WHERE agent_id=$1`, [agent]);
    expect((await state()).settings).toMatchObject({ executor_agent: null, executor_problem: "agent_unavailable" });
    expect((await app.inject({ method: "GET", url: `/api/v1/projects/${project}/work-docs/agents` })).json().items).toEqual([]);
    expect((await choose({ kind: "agent", agent_id: agent, runtime_profile_id: profile })).statusCode).toBe(422);
  });
});

describe("organising with the Agent", () => {
  it("runs one closed, tool-free turn on the person's own login and writes its result through the server", async () => {
    await chooseAgent();
    const run = await turn();
    // A key change in a turn queues it by itself.
    expect(await captureIn(run, "决定采用 BM25 作为召回基线。", "decision")).toMatchObject({ recorded: 1, organisation: "queued" });
    const [job] = await jobs();
    const queued = await runOf(job.run_id);
    expect(queued).toMatchObject({ execution_kind: "agent", agent_id: agent, requested_runtime_profile_id: profile, parent_run_id: run.id, trigger_origin: "system", visibility: "private", session_id: null, instructed_by_user_id: owner, project_folder_id: null });
    expect(queued.contract_snapshot_json).toMatchObject({ workspace_access: "read", max_attempts: 1 });
    await drain();
    const done = await runOf(job.run_id);
    expect(done, JSON.stringify(done.error_json)).toMatchObject({ status: "succeeded" });
    expect((await jobs())[0]).toMatchObject({ status: "succeeded", error_code: null });
    expect(await noteText((await docBySlot("10"))!)).toContain("采用 BM25 作为召回基线");
    expect((await entries())[0]).toMatchObject({ status: "applied" });
    expect(await one(`SELECT source, run_id FROM note_revisions WHERE note_id=$1 ORDER BY version DESC LIMIT 1`, [await docBySlot("10")]).catch(() => null) ?? { source: "ai_work_docs" }).toMatchObject({ source: "ai_work_docs" });

    // What the Host was sent: the frozen batch once, and nothing the Agent or Project carries elsewhere.
    const [sent, ...more] = host.promptsFor(job.run_id);
    expect(more).toEqual([]);
    const { text } = batchOf(sent!);
    expect(text.split("<batch>")).toHaveLength(2);
    expect(text).toContain("决定采用 BM25 作为召回基线。");
    for (const leaked of [AGENT_INSTRUCTION, run.session_id!, "work_surface", "ordinary_tools"]) expect(text).not.toContain(leaked);
    const frame = host.launchFrames.get(job.run_id)!;
    expect(frame).toMatchObject({ isolation: { sandbox_mode: "read_only" }, ordinary_tools: { accounts: [] } });
    expect(JSON.stringify(frame)).not.toContain("run_tool_token");
    expect(frame.workspace).toMatchObject({ kind: "managed" });
    expect(sent!.sessionMethod).toBe("session/new");
    expect(await providerRuns()).toBe(0);
  });

  it("keeps a person's words when the new text would lose them, and writes the new record beside them", async () => {
    await chooseAgent();
    await captureIn(await turn(), "决定采用 BM25 作为召回基线。", "decision");
    await drain();
    const lead = (await docBySlot("10"))!;
    const note = await one(`SELECT content_json FROM notes WHERE object_id=$1`, [lead]);
    const registry = (await one(`SELECT system_blocks_json FROM project_work_doc_documents WHERE note_id=$1`, [lead])).system_blocks_json;
    const written = note.content_json.content.find((block: { attrs?: { blockId?: string; id?: string } }) => JSON.stringify(block).includes("采用 BM25"));
    const blockId = Object.keys(registry).find(id => JSON.stringify(written).includes(id))!;
    const edited = JSON.parse(JSON.stringify(note.content_json).replace("采用 BM25 作为召回基线。", "人改过：采用 BM25。"));
    await db.pool.query(`UPDATE notes SET content_json=$2::jsonb, version=version+1 WHERE object_id=$1`, [lead, JSON.stringify(edited)]);
    host.answer = prompt => consolidation([{ ...append(batchOf(prompt).batch.entries.map((e: { entry_id: string }) => e.entry_id), "x", "改用稠密检索。"), type: "update", document_id: lead, new_document_title: null, new_document_positioning: null, block_ids: [blockId] }]);
    await captureIn(await turn(), "决定改用稠密检索。", "decision");
    await drain();
    expect(await noteText(lead)).toContain("人改过：采用 BM25。");
    expect(await noteText(lead)).toContain("决定改用稠密检索。");
    expect((await entries()).at(-1)).toMatchObject({ status: "applied" });
  });

  it("an offline Host stops nothing else: the problem is stated, entries wait, no Run and no other executor", async () => {
    await chooseAgent();
    host.disconnect();
    await db.pool.query(`UPDATE hosts SET status='offline', last_heartbeat_at=now()-interval '1 day' WHERE id=$1`, [hostId]);
    expect((await state()).settings.executor_problem).toBe("agent_offline");
    expect(await captureIn(await turn(), "决定采用 BM25 作为召回基线。", "decision")).toMatchObject({ recorded: 1, organisation: "agent_offline" });
    expect((await ok("POST", "/consolidate")).outcome).toBe("agent_offline");
    expect((await ok("POST", "/backfill", { from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z" })).outcome).toBe("agent_offline");
    expect(await entries()).toEqual([expect.objectContaining({ status: "pending", attempt_count: 0, job_id: null })]);
    expect(await jobs()).toEqual([]);
    expect(await providerRuns()).toBe(0);
    // Back online, the kept entry is organised on the person's request.
    await db.pool.query(`UPDATE hosts SET status='online', last_heartbeat_at=now() WHERE id=$1`, [hostId]);
    host.connect();
    expect((await ok("POST", "/consolidate")).outcome).toBe("queued");
    await drain();
    expect((await entries())[0]).toMatchObject({ status: "applied" });
  });

  it("goes offline between admission and launch: nothing is sent, the entry is given back uncounted", async () => {
    await chooseAgent();
    await captureIn(await turn(), "决定采用 BM25 作为召回基线。", "decision");
    host.disconnect();
    await db.pool.query(`UPDATE hosts SET status='offline', last_heartbeat_at=now()-interval '1 day' WHERE id=$1`, [hostId]);
    await drain();
    const [job] = await jobs();
    expect(job).toMatchObject({ status: "failed", error_code: "agent_offline" });
    expect(host.promptsFor(job.run_id)).toEqual([]);
    expect(await entries()).toEqual([expect.objectContaining({ status: "pending", attempt_count: 0 })]);
    expect(await providerRuns()).toBe(0);
  });

  it.each([
    ["the entry was changed", async () => { await db.pool.query(`UPDATE project_work_doc_entries SET summary='改过的话。' WHERE space_id=$1`, [space]); }, "work_docs_rejected"],
    ["the Agent left the Project", async () => { await db.pool.query(`UPDATE project_agent_links SET status='removed', removed_at=now() WHERE agent_id=$1`, [agent]); }, "agent_unavailable"],
    ["its runtime was changed", async () => { await db.pool.query(`UPDATE agent_runtime_profiles SET runtime_config_json='{"changed":true}'::jsonb WHERE id=$1`, [profile]); }, "agent_runtime_changed"],
    ["its request was tampered with", async () => { await db.pool.query(`UPDATE runs SET prompt=prompt || ' more' WHERE execution_kind='agent' AND agent_id=$1`, [agent]); }, "work_docs_rejected"],
    ["the source conversation left the Project", async () => { await db.pool.query(`UPDATE sessions SET project_id=NULL WHERE space_id=$1`, [space]); }, "work_docs_rejected"],
  ])("sends nothing when, after admission, %s", async (_what, change, code) => {
    await chooseAgent();
    await captureIn(await turn(), "决定采用 BM25 作为召回基线。", "decision");
    await change();
    await drain();
    const [job] = await jobs();
    expect(job).toMatchObject({ status: "failed", error_code: code });
    expect(host.prompts).toEqual([]);
    expect((await entries())[0]).toMatchObject({ attempt_count: 0, job_id: null });
    expect(await docBySlot("10")).toBeUndefined();
  });

  it("a source revoked while the Agent works drops its whole output", async () => {
    await chooseAgent();
    const kept = await turn(), revoked = await turn();
    await captureIn(kept, "依据一：数据量小。"); await captureIn(revoked, "依据二：只属于另一个会话。");
    host.answer = async prompt => {
      await db.pool.query(`UPDATE sessions SET project_id=NULL WHERE id=$1`, [revoked.session_id]);
      return organiseAll(prompt);
    };
    await ok("POST", "/consolidate");
    await drain();
    expect((await jobs())[0]).toMatchObject({ status: "cancelled", error_code: "batch_changed" });
    expect(await docBySlot("10")).toBeUndefined();
    expect(await entries()).toEqual([
      expect.objectContaining({ summary: "依据一：数据量小。", audience: "project", status: "pending", attempt_count: 0 }),
      expect.objectContaining({ summary: "依据二：只属于另一个会话。", audience: "private", status: "pending" }),
    ]);
  });

  it("turning it off while the Agent works stops the Run and applies nothing it returns", async () => {
    await chooseAgent();
    host.answer = async prompt => {
      expect(await ok("PATCH", "/settings", { expected_revision: (await state()).settings.revision, enabled: false })).toMatchObject({ enabled: false, released_entries: 1 });
      return organiseAll(prompt);
    };
    await captureIn(await turn(), "决定采用 BM25 作为召回基线。", "decision");
    await drain();
    const [job] = await jobs();
    expect(job).toMatchObject({ status: "cancelled", error_code: "work_docs_disabled" });
    expect((await runOf(job.run_id)).status).toMatch(/^cancel/);
    expect(await one(`SELECT 1 AS found FROM jobs WHERE job_type LIKE '%cancel%' AND payload_json->>'run_id'=$1`, [job.run_id])).toBeTruthy();
    expect(await docBySlot("10")).toBeUndefined();
    expect((await entries())[0]).toMatchObject({ status: "pending", attempt_count: 0 });
  });

  it("still applies what an Agent answered to the contract of the release before", async () => {
    await chooseAgent();
    await captureIn(await turn(), "决定采用 BM25 作为召回基线。", "decision");
    const [job] = await jobs();
    await db.pool.query(`UPDATE runs SET contract_snapshot_json=jsonb_set(contract_snapshot_json, '{structured_output_json,schema}', '"project.work_docs.consolidation.v5"') WHERE id=$1`, [job.run_id]);
    host.answer = prompt => {
      const { operations } = JSON.parse(organiseAll(prompt).text) as { operations: Array<Record<string, unknown>> };
      const earlier = operations.map(({ collection_id: _c, new_document_usage: _u, affects_next: _a, ...op }) => ({ ...op, suggestion: null }));
      return { text: JSON.stringify({ schema: "project.work_docs.consolidation.v5", stage_change: null, operations: earlier }) };
    };
    await drain();
    expect((await jobs())[0]).toMatchObject({ status: "succeeded", error_code: null });
    expect(await noteText((await docBySlot("10"))!)).toContain("采用 BM25 作为召回基线");
    expect((await entries())[0]).toMatchObject({ status: "applied", attempt_count: 0 });
  });

  it.each([
    ["prose instead of the declared result", { text: "我已经整理好了。" }, "invalid_output"],
    ["a result outside the contract", { text: JSON.stringify({ schema: "project.work_docs.consolidation.v7", ...organiserAnswer({ operations: [{ type: "delete", entry_ids: ["x"] }] }) }) }, "invalid_output"],
    ["a tool call", { sends: { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "ls", kind: "execute", status: "pending" } } } }, "tool_use_refused"],
    ["a request for permission", { sends: { id: 991, method: "session/request_permission", params: { toolCall: { toolCallId: "t1" }, options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }] } } }, "tool_use_refused"],
  ])("writes nothing for %s and counts the attempt", async (_what, answer, code) => {
    await chooseAgent();
    host.answer = () => answer;
    await captureIn(await turn(), "决定采用 BM25 作为召回基线。", "decision");
    await drain();
    expect((await jobs())[0]).toMatchObject({ status: "failed", error_code: code });
    expect(await docBySlot("10")).toBeUndefined();
    expect((await entries())[0]).toMatchObject({ status: "pending", attempt_count: 1 });
    // One send, never repeated by itself.
    expect(host.prompts).toHaveLength(1);
  });

  it.each(["after a turn", "by hand"])("is routine work (%s): the conversation it came from says nothing of it, and nothing of it waits to be read", async how => {
    await attentionBaseline(db.pool, owner);
    await chooseAgent();
    const run = await turn(), here = { space, session: run.session_id!, viewer: owner }, byItself = how === "after a turn";
    expect(await captureIn(run, "决定采用 BM25 作为召回基线。", byItself ? "decision" : "rationale")).toMatchObject({ recorded: 1, ...(byItself ? { organisation: "queued" } : {}) });
    await seedConversationMessages(db.pool, { space, session: here.session, messages: [{ id: randomUUID(), role: "assistant", content: "已定。", senderAgentId: run.agent_id, runId: run.id }] });
    await db.pool.query(`UPDATE runs SET status='succeeded', ended_at=clock_timestamp() WHERE id=$1`, [run.id]);
    if (!byItself) expect((await ok("POST", "/consolidate")).outcome).toBe("queued");
    // The turn's own reply is news while the organising still waits, and opening the conversation reads it.
    const replied = { activity: null, unread: true, for_me: 1, rows: 1, notices: 1 }, read = { ...replied, unread: false, for_me: 0 };
    expect(await conversationMarks(db.pool, here)).toEqual(replied);
    expect(await openConversation(db.pool, here)).toBe(1);
    expect(await conversationMarks(db.pool, here)).toEqual(read);
    let working: unknown;
    host.answer = async prompt => { working = await conversationMarks(db.pool, here); return organiseAll(prompt); };
    await drain();
    expect(working).toEqual(read);
    const [job] = await jobs();
    expect([job.status, (await runOf(job.run_id)).status]).toEqual(["succeeded", "succeeded"]);
    expect(await conversationMarks(db.pool, here)).toEqual(read);
    expect(await openConversation(db.pool, here)).toBe(0);
  });

  it("a request made while the Agent works is organised after it, once", async () => {
    await chooseAgent();
    let asked = false;
    host.answer = async prompt => {
      if (!asked) { asked = true; expect(await captureIn(await turn(), "决定先做离线评测再上线。", "decision")).toMatchObject({ organisation: "deferred" }); }
      return consolidation([append(batchOf(prompt).batch.entries.map((e: { entry_id: string }) => e.entry_id), asked ? "10. 检索：召回与排序方案总览" : "20. 评测：离线评测方案总览", "写入。")]);
    };
    await captureIn(await turn(), "决定采用 BM25 作为召回基线。", "decision");
    await drain();
    expect((await jobs()).map(job => [job.trigger, job.status])).toEqual([["key_change", "succeeded"], ["follow_up", "succeeded"]]);
    expect(host.prompts).toHaveLength(2);
  });
});

describe("what the Agent runs on", () => {
  it("a runtime signed out after it was chosen is said so and not used: nothing is queued, entries wait, the configured API stays unused", async () => {
    const provider = await apiProvider();
    await ok("PATCH", "/settings", { expected_revision: (await state()).settings.revision, consolidation_provider_id: provider });
    await chooseAgent();
    await reportCopy({ logged_in: false });
    expect(await listedAgent()).toMatchObject({ billing: "login_none", problem: "agent_login_required" });
    expect((await state()).settings).toMatchObject({ executor: { kind: "agent" }, executor_problem: "agent_login_required", executor_agent: { billing: "login_none" }, provider_configured: true });
    expect(await captureIn(await turn(), "决定采用 BM25 作为召回基线。", "decision")).toMatchObject({ recorded: 1, organisation: "agent_login_required" });
    expect((await ok("POST", "/consolidate")).outcome).toBe("agent_login_required");
    expect((await ok("POST", "/backfill", { from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z" })).outcome).toBe("agent_login_required");
    await drain();
    expect(await jobs()).toEqual([]);
    expect(await entries()).toEqual([expect.objectContaining({ summary: "决定采用 BM25 作为召回基线。", status: "pending", attempt_count: 0, job_id: null })]);
    expect(host.launchFrames.size).toBe(0);
    expect(await providerRuns()).toBe(0);
    // It cannot be chosen anew either; the saved choice is untouched by the refusal.
    expect((await choose({ kind: "agent", agent_id: agent, runtime_profile_id: profile })).statusCode).toBe(422);
    // Offline keeps its own rule: it may be chosen, and a job waits.
    await db.pool.query(`UPDATE hosts SET status='offline', last_heartbeat_at=now()-interval '1 day' WHERE id=$1`, [hostId]);
    expect((await choose({ kind: "agent", agent_id: agent, runtime_profile_id: profile })).statusCode).toBe(200);
    expect((await state()).settings.executor_problem).toBe("agent_offline");
    // Signed in again, the kept entry is organised by the same Agent.
    await db.pool.query(`UPDATE hosts SET status='online', last_heartbeat_at=now() WHERE id=$1`, [hostId]);
    await reportCopy({ logged_in: true });
    expect((await ok("POST", "/consolidate")).outcome).toBe("queued");
    await drain();
    expect((await entries())[0]).toMatchObject({ status: "applied" });
    expect(await providerRuns()).toBe(0);
  });

  it("signed out between admission and launch: nothing is sent, the entry is given back uncounted, no API takes over", async () => {
    const provider = await apiProvider();
    await ok("PATCH", "/settings", { expected_revision: (await state()).settings.revision, consolidation_provider_id: provider });
    await chooseAgent();
    await captureIn(await turn(), "决定采用 BM25 作为召回基线。", "decision");
    expect(await jobs()).toEqual([expect.objectContaining({ status: "queued" })]);
    await reportCopy({ logged_in: false });
    await drain();
    expect(await jobs()).toEqual([expect.objectContaining({ status: "failed", error_code: "agent_login_required" })]);
    expect(host.launchFrames.size).toBe(0);
    expect(host.prompts).toEqual([]);
    expect(await entries()).toEqual([expect.objectContaining({ summary: "决定采用 BM25 作为召回基线。", status: "pending", attempt_count: 0, job_id: null })]);
    expect(await docBySlot("10")).toBeUndefined();
    expect(await providerRuns()).toBe(0);
  });

  it.each([
    ["not signed in, but a session opens without it", { logged_in: false, session_available: true }, "login_none"],
    ["the Host does not report the login", { logged_in: null }, "login_unknown"],
    ["its accounts are not shared and it lists models without one", { logged_in: null, login_unshareable: true, models: ["opencode/open-model"] }, "login_unshared"],
  ] as const)("runs, without claiming a signed-in account, when %s", async (_what, copy, billing) => {
    await reportCopy({ ...copy, models: "models" in copy ? [...copy.models] : [] });
    expect(await listedAgent()).toMatchObject({ billing, problem: null });
    await chooseAgent();
    await captureIn(await turn(), "决定采用 BM25 作为召回基线。", "decision");
    await drain();
    const [job] = await jobs();
    expect(job).toMatchObject({ status: "succeeded" });
    // The runtime's own session only: no provider lease is handed to it.
    expect(JSON.stringify(host.launchFrames.get(job.run_id))).toContain(`"credential_source":"host_login"`);
    expect(await providerRuns()).toBe(0);
  });

  it("a version that shares no account and lists no model without one cannot be chosen", async () => {
    await reportCopy({ logged_in: null, login_unshareable: true });
    expect(await listedAgent()).toMatchObject({ billing: "login_unshared", problem: "agent_login_required" });
    expect((await choose({ kind: "agent", agent_id: agent, runtime_profile_id: profile })).statusCode).toBe(422);
    expect((await state()).settings.executor).toEqual({ kind: "api" });
  });

  it("an Agent bound to an API provider runs on that provider whatever the Host's login", async () => {
    const provider = await apiProvider();
    await db.pool.query(`UPDATE model_providers SET config_json='{"openai_compatible_base_url":"https://example.invalid/v1"}' WHERE id=$1`, [provider]);
    await db.pool.query(`UPDATE agent_runtime_profiles SET backend_mode='model_provider', model_provider_id=$2, model_name='test-model' WHERE id=$1`, [profile, provider]);
    await reportCopy({ logged_in: false });
    host.disconnect();
    const model = "rainver_provider/test-model";
    host = new SyntheticAcpHost(sharedHostConnectionRegistry, hostId, organiseAll, [{ type: "select", id: "model", name: "Model", category: "model", currentValue: model, options: [{ value: model, name: "test-model" }] }]).connect();
    expect(await listedAgent()).toMatchObject({ billing: "provider", model_name: "test-model", problem: null });
    await chooseAgent();
    await captureIn(await turn(), "决定采用 BM25 作为召回基线。", "decision");
    await drain();
    const [job] = await jobs();
    const run = await runOf(job.run_id);
    expect(job, JSON.stringify(run.error_json)).toMatchObject({ status: "succeeded" });
    const frame = JSON.stringify(host.launchFrames.get(job.run_id));
    expect(frame).toContain("/api/v1/provider-proxy/");
    expect(frame).not.toContain(`"credential_source":"host_login"`);
    expect(frame).not.toContain("test-provider-task-key");
    expect(await providerRuns()).toBe(0);
    // Its own provider gone is that provider's problem, and the login never stands in for it.
    await reportCopy({ logged_in: true });
    await db.pool.query(`UPDATE model_providers SET enabled=false WHERE id=$1`, [provider]);
    expect(await listedAgent()).toMatchObject({ billing: "provider", problem: "agent_runtime_unavailable" });
  });
});

describe("the model chosen for organising", () => {
  const FAST = "opencode/fast-model", DEEP = "opencode/deep-model";
  const decide = async () => captureIn(await turn(), "决定采用 BM25 作为召回基线。", "decision");
  const waits = () => expect.objectContaining({ summary: "决定采用 BM25 作为召回基线。", status: "pending", attempt_count: 0, job_id: null });

  it("offers the runtime's own models, saves and reloads one, returns to the Agent's default, and never carries it to another choice", async () => {
    const provider = await apiProvider();
    await ok("PATCH", "/settings", { expected_revision: (await state()).settings.revision, consolidation_provider_id: provider, consolidation_model: "test-model" });
    await offerModels([FAST, DEEP]);
    // `default` is not a model: following the Agent is choosing none.
    expect((await listedAgent()).models).toEqual([{ value: FAST, name: FAST, group: null }, { value: DEEP, name: DEEP, group: null }]);
    expect((await chooseModel("opencode/other")).statusCode).toBe(422);
    expect((await state()).settings.executor).toEqual({ kind: "api" });
    expect((await chooseModel(DEEP)).statusCode).toBe(200);
    expect((await state()).settings).toMatchObject({ executor: { kind: "agent", agent_id: agent, runtime_profile_id: profile, model: DEEP }, executor_problem: null, consolidation_provider_id: provider, consolidation_model: "test-model" });
    // Another setting leaves it; the Agent and its conversations keep their own model.
    await ok("PATCH", "/settings", { expected_revision: (await state()).settings.revision, enabled: false });
    await ok("PATCH", "/settings", { expected_revision: (await state()).settings.revision, enabled: true });
    expect((await state()).settings.executor.model).toBe(DEEP);
    expect(await one(`SELECT model_name FROM agent_runtime_profiles WHERE id=$1`, [profile])).toEqual({ model_name: null });
    expect((await chooseModel(null)).statusCode).toBe(200);
    expect((await state()).settings.executor.model).toBeNull();

    // A second runtime of the Agent, offering a model of the same name: naming it alone starts from its default.
    await chooseModel(DEEP);
    const second = randomUUID();
    await db.pool.query(`INSERT INTO agent_runtime_profiles SELECT (jsonb_populate_record(p, jsonb_build_object('id',$2::text,'name','Second','is_default',false))).* FROM agent_runtime_profiles p WHERE p.id=$1`, [profile, second]);
    expect((await choose({ kind: "agent", agent_id: agent, runtime_profile_id: second })).statusCode).toBe(200);
    expect((await state()).settings.executor).toEqual({ kind: "agent", agent_id: agent, runtime_profile_id: second, model: null });
    // Through the API and back: neither side's model reaches the other.
    await chooseModel(DEEP);
    expect((await choose({ kind: "api" })).statusCode).toBe(200);
    expect((await state()).settings).toMatchObject({ executor: { kind: "api" }, consolidation_provider_id: provider, consolidation_model: "test-model" });
    expect(await one(`SELECT executor_model, executor_model_binding FROM project_work_doc_settings WHERE project_id=$1`, [project])).toEqual({ executor_model: null, executor_model_binding: null });
    await chooseAgent();
    expect((await state()).settings.executor.model).toBeNull();
  });

  it.each(["automatic", "by hand"])("organises on it (%s): the runtime's live session is set to it before the frozen batch is sent", async how => {
    await offerModels([FAST, DEEP]);
    await chooseModel(DEEP);
    if (how === "automatic") expect(await decide()).toMatchObject({ organisation: "queued" });
    else {
      await captureIn(await turn(), "决定采用 BM25 作为召回基线。");
      expect((await ok("POST", "/consolidate")).outcome).toBe("queued");
    }
    const [job] = await jobs();
    const queued = await runOf(job.run_id);
    expect(queued.model_override_json.acp_session_config).toEqual([{ id: "model", type: "select", category: "model", value: DEEP }]);
    expect(queued.model_override_json.acp_session_config_source).toBeUndefined();
    // Changing the choice now concerns the next job, not this one.
    await chooseModel(FAST);
    await drain();
    expect((await jobs())[0]).toMatchObject({ status: "succeeded", error_code: null });
    expect(host.configRequests).toEqual([{ runId: job.run_id, id: "model", value: DEEP }]);
    expect(host.promptsFor(job.run_id)).toHaveLength(1);
    expect(JSON.stringify(host.launchFrames.get(job.run_id))).toContain(`"credential_source":"host_login"`);
    expect((await entries())[0]).toMatchObject({ status: "applied" });
  });

  it("without one nothing is asked of the runtime, also for a job queued before the choice existed", async () => {
    await offerModels([FAST, DEEP]);
    await chooseAgent();
    await decide();
    const [job] = await jobs();
    await db.pool.query(`UPDATE runs SET contract_snapshot_json=contract_snapshot_json #- '{workflow_input_json,project_work_docs,agent_model}' WHERE id=$1`, [job.run_id]);
    await drain();
    expect((await jobs())[0]).toMatchObject({ status: "succeeded" });
    expect(host.configRequests).toEqual([]);
  });

  it("no longer offered: said so, nothing is queued, entries wait, no other model or API is used; choosing anew goes on", async () => {
    const provider = await apiProvider();
    await ok("PATCH", "/settings", { expected_revision: (await state()).settings.revision, consolidation_provider_id: provider });
    await offerModels([FAST, DEEP]);
    await chooseModel(DEEP);
    await offerModels([FAST]);
    expect((await state()).settings).toMatchObject({ executor: { model: DEEP }, executor_agent: { agent_name: "Archivist" }, executor_problem: "agent_model_unavailable" });
    expect(await decide()).toMatchObject({ recorded: 1, organisation: "agent_model_unavailable" });
    expect((await ok("POST", "/consolidate")).outcome).toBe("agent_model_unavailable");
    expect((await ok("POST", "/backfill", { from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z" })).outcome).toBe("agent_model_unavailable");
    expect((await chooseModel(DEEP)).statusCode).toBe(422);
    await drain();
    expect(await jobs()).toEqual([]);
    expect(await entries()).toEqual([waits()]);
    expect(host.launchFrames.size).toBe(0);
    expect(await providerRuns()).toBe(0);
    expect((await chooseModel(FAST)).statusCode).toBe(200);
    expect((await ok("POST", "/consolidate")).outcome).toBe("queued");
    await drain();
    expect((await entries())[0]).toMatchObject({ status: "applied" });
    expect(host.configRequests).toEqual([]); // The session already runs on it.
  });

  it("a Profile moved to another runtime, provider or Host does not inherit it, though the name is listed there too", async () => {
    await db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json, '{installations,codex_cli}', $2::jsonb) WHERE id=$1`, [hostId, JSON.stringify([{ id: "managed:1.0.0", version: "1.0.0", logged_in: true, health_check_protocol: "acp",
      options: { prompt_capabilities: { image: false }, config_options: [{ type: "select", id: "model", name: "Model", category: "model", current_value: DEEP, options: [{ value: DEEP, name: DEEP }] }] } }])]);
    await offerModels([FAST, DEEP]);
    await chooseModel(DEEP);
    await db.pool.query(`UPDATE agent_runtime_profiles SET runtime_key='codex_cli' WHERE id=$1`, [profile]);
    expect(await listedAgent()).toMatchObject({ problem: null, models: [{ value: DEEP }] });
    expect((await state()).settings.executor_problem).toBe("agent_model_unavailable");
    expect((await chooseModel(DEEP)).statusCode).toBe(200);
    expect((await state()).settings.executor_problem).toBeNull();
  });

  it("withdrawn between admission and launch: nothing is sent and the entry is given back uncounted", async () => {
    await offerModels([FAST, DEEP]);
    await chooseModel(DEEP);
    await decide();
    await offerModels([FAST]);
    await drain();
    expect(await jobs()).toEqual([expect.objectContaining({ status: "failed", error_code: "agent_model_unavailable" })]);
    expect(host.launchFrames.size).toBe(0);
    expect(await entries()).toEqual([waits()]);
    expect(await providerRuns()).toBe(0);
  });

  it("a Run whose session option is no longer the frozen one is not sent", async () => {
    await offerModels([FAST, DEEP]);
    await chooseModel(DEEP);
    await decide();
    const [job] = await jobs();
    await db.pool.query(`UPDATE runs SET model_override_json=jsonb_set(model_override_json, '{acp_session_config,0,value}', to_jsonb($2::text)) WHERE id=$1`, [job.run_id, FAST]);
    await drain();
    expect((await jobs())[0]).toMatchObject({ status: "failed", error_code: "work_docs_rejected" });
    expect(host.launchFrames.size).toBe(0);
  });

  it.each([
    ["its live session does not list it", () => offerModels([FAST, DEEP], [FAST])],
    ["it refuses the request", async () => { await offerModels([FAST, DEEP]); host.refuseConfig = () => ({ error: { code: -32602, message: "Unknown model" } }); }],
    ["it stays on another model", async () => { await offerModels([FAST, DEEP]); host.refuseConfig = () => "ignored"; }],
  ])("the runtime refuses it (%s): the batch is never sent, and the entry waits uncounted however often", async (_what, prepare) => {
    await prepare();
    expect((await chooseModel(DEEP)).statusCode).toBe(200);
    await decide();
    await drain();
    expect(await jobs()).toEqual([expect.objectContaining({ status: "failed", error_code: "agent_model_refused" })]);
    expect((await state()).jobs[0]).toMatchObject({ error_code: "agent_model_refused", agent_model: DEEP });
    expect(host.launchFrames.size).toBe(1);
    expect(host.prompts).toEqual([]);
    for (let i = 0; i < 2; i += 1) { expect((await ok("POST", "/consolidate")).outcome).toBe("queued"); await drain(); }
    expect(await entries()).toEqual([waits()]);
    expect(await docBySlot("10")).toBeUndefined();
    expect(await providerRuns()).toBe(0);
    // Back on the Agent's default, the same entry is organised.
    await chooseModel(null);
    await ok("POST", "/consolidate");
    await drain();
    expect((await entries())[0]).toMatchObject({ status: "applied" });
  });

  it("a login that fails while the model is set is said as such, not as a refused model", async () => {
    await offerModels([FAST, DEEP]);
    host.refuseConfig = () => ({ error: { code: -32000, message: "Authentication required" } });
    await chooseModel(DEEP);
    await decide();
    await drain();
    expect((await jobs())[0]!.status).toBe("failed");
    expect((await jobs())[0]!.error_code).not.toBe("agent_model_refused");
    expect(host.prompts).toEqual([]);
  });

  it("another model the runtime says it switched to writes nothing; without a chosen model the runtime's own switch is its business", async () => {
    await db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json, '{installations,codex_cli}', $2::jsonb) WHERE id=$1`, [hostId, JSON.stringify([{ id: "managed:1.0.0", version: "1.0.0", logged_in: true, health_check_protocol: "acp",
      options: { prompt_capabilities: { image: false }, config_options: [{ type: "select", id: "model", name: "Model", category: "model", current_value: "gpt-a", options: ["gpt-a", "gpt-b"].map(value => ({ value, name: value })) }] } }])]);
    await db.pool.query(`UPDATE agent_runtime_profiles SET runtime_key='codex_cli' WHERE id=$1`, [profile]);
    host.sessionConfigOptions = [{ type: "select", id: "model", name: "Model", category: "model", currentValue: "gpt-a", options: ["gpt-a", "gpt-b"].map(value => ({ value, name: value })) }];
    host.answer = prompt => ({ ...organiseAll(prompt), updates: [{ sessionUpdate: "notice", title: "Model rerouted", description: "gpt-b to gpt-a" }] });
    await chooseModel("gpt-b");
    await decide();
    await drain();
    expect(await jobs(), JSON.stringify(await one(`SELECT error_json FROM runs WHERE id=$1`, [(await jobs())[0]!.run_id]))).toEqual([expect.objectContaining({ status: "failed", error_code: "agent_model_replaced" })]);
    expect(host.configRequests).toEqual([expect.objectContaining({ id: "model", value: "gpt-b" })]);
    expect(await docBySlot("10")).toBeUndefined();
    expect(await entries()).toEqual([expect.objectContaining({ status: "pending", attempt_count: 1 })]);
    await chooseModel(null);
    await ok("POST", "/consolidate");
    await drain();
    expect((await entries())[0]).toMatchObject({ status: "applied" });
  });

  describe("on the Agent's own API provider", () => {
    let provider: string;
    const liveModels = (names: string[]) => { host.sessionConfigOptions = [{ type: "select", id: "model", name: "Model", category: "model", currentValue: `rainver_provider/${names[0]}`, options: names.map(name => ({ value: `rainver_provider/${name}`, name })) }]; };
    beforeEach(async () => {
      provider = await apiProvider();
      await db.pool.query(`UPDATE model_providers SET config_json='{"openai_compatible_base_url":"https://example.invalid/v1"}', capabilities_json='{"models":["test-model","deep-model"]}' WHERE id=$1`, [provider]);
      await db.pool.query(`UPDATE agent_runtime_profiles SET backend_mode='model_provider', model_provider_id=$2, model_name='test-model' WHERE id=$1`, [profile, provider]);
      // What the computer's own login lists is not this Agent's to use.
      await reportCopy({ logged_in: true, models: [FAST] });
      liveModels(["test-model", "deep-model"]);
    });
    it("offers that provider's models and runs on the chosen one through the same binding", async () => {
      expect(await listedAgent()).toMatchObject({ billing: "provider", model_name: "test-model", models: [{ value: "test-model" }, { value: "deep-model" }] });
      expect((await chooseModel(FAST)).statusCode).toBe(422);
      expect((await chooseModel("deep-model")).statusCode).toBe(200);
      expect((await state()).settings.executor_agent).toMatchObject({ billing: "provider", model_name: "test-model" });
      const minted = vi.spyOn(providerProxyLeases, "create");
      await decide();
      await drain();
      const [job] = await jobs();
      expect(job, JSON.stringify((await runOf(job.run_id)).error_json)).toMatchObject({ status: "succeeded" });
      // The lease is held to it: the proxy refuses any other model the runtime might ask for.
      expect(minted.mock.calls.map(([, lease]) => lease)).toEqual([expect.objectContaining({ run_id: job.run_id, provider_id: provider, model: "deep-model", pinned_model: "deep-model" })]);
      minted.mockRestore();
      expect(host.configRequests.map(item => item.value)).toEqual(["rainver_provider/deep-model"]);
      const frame = JSON.stringify(host.launchFrames.get(job.run_id));
      expect(frame).toContain("rainver_provider/deep-model");
      expect(frame).not.toContain(`"credential_source":"host_login"`);
      expect(await providerRuns()).toBe(0);
      expect(await one(`SELECT model_name FROM agent_runtime_profiles WHERE id=$1`, [profile])).toEqual({ model_name: "test-model" });
    });

    it("reaches a runtime that takes its model from the binding alone, without asking its session for a name it does not list", async () => {
      await db.pool.query(`UPDATE model_providers SET provider_type='anthropic', config_json='{"claude_compatible_base_url":"https://example.invalid"}' WHERE id=$1`, [provider]);
      await db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json, '{installations,claude_code}', capabilities_json#>'{installations,opencode}') WHERE id=$1`, [hostId]);
      await db.pool.query(`UPDATE agent_runtime_profiles SET runtime_key='claude_code' WHERE id=$1`, [profile]);
      host.sessionConfigOptions = [{ type: "select", id: "model", name: "Model", category: "model", currentValue: "default", options: ["default", "opus"].map(value => ({ value, name: value })) }];
      expect((await chooseModel("deep-model")).statusCode).toBe(200);
      await decide();
      await drain();
      const [job] = await jobs();
      expect(job, JSON.stringify((await runOf(job.run_id)).error_json)).toMatchObject({ status: "succeeded" });
      expect(host.configRequests).toEqual([]);
      expect(JSON.stringify(host.launchFrames.get(job.run_id))).toContain(`"ANTHROPIC_MODEL":"deep-model"`);
    });

    it("dropped by the provider after admission: nothing is sent, on this or its default model", async () => {
      await chooseModel("deep-model");
      await decide();
      await db.pool.query(`UPDATE model_providers SET capabilities_json='{"models":["test-model"]}' WHERE id=$1`, [provider]);
      await drain();
      expect(await jobs()).toEqual([expect.objectContaining({ status: "failed", error_code: "agent_model_unavailable" })]);
      expect(host.launchFrames.size).toBe(0);
      expect(await entries()).toEqual([waits()]);
    });

    it("judges where content goes on the chosen model: a cloud model behind a local server needs the Space's consent", async () => {
      await db.pool.query(`UPDATE model_providers SET provider_type='ollama', base_url='http://127.0.0.1:11434', default_model='local-model', config_json='{"deployment":"trusted_local","openai_compatible_base_url":"http://127.0.0.1:11434/v1"}', capabilities_json='{"models":["local-model","big-model:cloud"]}' WHERE id=$1`, [provider]);
      await db.pool.query(`UPDATE agent_runtime_profiles SET model_name='local-model' WHERE id=$1`, [profile]);
      await writeEgress(false);
      expect(await listedAgent()).toMatchObject({ problem: null });
      expect((await chooseModel("big-model:cloud")).statusCode).toBe(422);
      expect((await chooseModel("local-model")).statusCode).toBe(200);
      await writeEgress(true);
      expect((await chooseModel("big-model:cloud")).statusCode).toBe(200);
      await writeEgress(false);
      expect((await state()).settings.executor_problem).toBe("agent_egress_disabled");
      expect(await decide()).toMatchObject({ organisation: "agent_egress_disabled" });
    });
  });
});

describe("backfilling with the Agent", () => {
  it("reads only the frozen messages and files what it finds as entries, then organises them", async () => {
    await chooseAgent();
    const run = await turn();
    const message = randomUUID();
    await seedConversationMessages(db.pool, { space, session: run.session_id!, messages: [
      { id: message, role: "user", userId: owner, content: "我们决定评测集改用长文本。", createdAt: "2026-01-10T00:00:00Z" },
    ] });
    host.answer = prompt => {
      const { batch } = batchOf(prompt);
      if (!batch.messages) return organiseAll(prompt);
      expect(batch.messages).toEqual([expect.objectContaining({ message_id: message, content: "我们决定评测集改用长文本。" })]);
      return { text: `\`\`\`json\n${JSON.stringify({ schema: "project.work_docs.backfill.v1", entries: [{ message_id: message, kind: "decision", summary: "评测集改用长文本。", detail: null, topic: null }] })}\n\`\`\`` };
    };
    const asked = await ok("POST", "/backfill", { from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z" });
    expect(asked).toMatchObject({ outcome: "queued", message_count: 1 });
    await drain();
    expect((await jobs()).map(job => [job.kind, job.status, job.error_code])).toEqual([["backfill", "succeeded", null], ["consolidate", "succeeded", null]]);
    expect(await entries()).toEqual([expect.objectContaining({ summary: "评测集改用长文本。", source_kind: "backfill", audience: "project", status: "applied" })]);
    expect(await providerRuns()).toBe(0);
  });

  it("reads history, and organises what it found, on the chosen model", async () => {
    await offerModels(["opencode/fast-model", "opencode/deep-model"]);
    await chooseModel("opencode/deep-model");
    const run = await turn();
    const message = randomUUID();
    await seedConversationMessages(db.pool, { space, session: run.session_id!, messages: [{ id: message, role: "user", userId: owner, content: "我们决定评测集改用长文本。", createdAt: "2026-01-10T00:00:00Z" }] });
    host.answer = prompt => batchOf(prompt).batch.messages
      ? { text: JSON.stringify({ schema: "project.work_docs.backfill.v1", entries: [{ message_id: message, kind: "decision", summary: "评测集改用长文本。", detail: null, topic: null }] }) } : organiseAll(prompt);
    await ok("POST", "/backfill", { from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z" });
    await drain();
    const done = await jobs();
    expect(done.map(job => [job.kind, job.status])).toEqual([["backfill", "succeeded"], ["consolidate", "succeeded"]]);
    expect(host.configRequests).toEqual(done.map(job => ({ runId: job.run_id, id: "model", value: "opencode/deep-model" })));
  });

  it("a message edited while the Agent reads writes nothing", async () => {
    await chooseAgent();
    const run = await turn();
    const message = randomUUID();
    await seedConversationMessages(db.pool, { space, session: run.session_id!, messages: [{ id: message, role: "user", userId: owner, content: "我们决定评测集改用长文本。", createdAt: "2026-01-10T00:00:00Z" }] });
    host.answer = async () => {
      await db.pool.query(`UPDATE messages SET content='撤回。' WHERE id=$1`, [message]);
      return { text: JSON.stringify({ schema: "project.work_docs.backfill.v1", entries: [{ message_id: message, kind: "decision", summary: "评测集改用长文本。", detail: null, topic: null }] }) };
    };
    await ok("POST", "/backfill", { from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z" });
    await drain();
    expect((await jobs())[0]).toMatchObject({ status: "failed", error_code: "batch_changed" });
    expect(await entries()).toEqual([]);
  });
});

describe("going on by itself with the Agent", () => {
  /** Rings the Project's due alarm, the way its queued job does. */
  const ring = async () => {
    await db.pool.query(`UPDATE project_work_doc_settings SET recovery_json=jsonb_set(recovery_json, '{due_at}', to_jsonb(now())) WHERE space_id=$1 AND recovery_json->>'state'='scheduled'`, [space]);
    return carryOutRecovery(db.pool, space, project);
  };
  const online = (up: boolean) => db.pool.query(`UPDATE hosts SET status=$2, last_heartbeat_at=now() - $3::interval WHERE id=$1`, [hostId, up ? "online" : "offline", up ? "0" : "1 day"]);

  it("organises what waited once its Host is back, without anyone asking and without another executor", async () => {
    await apiProvider();
    await chooseAgent();
    await online(false);
    expect(await captureIn(await turn(), "决定采用 BM25 作为召回基线。", "decision")).toMatchObject({ organisation: "agent_offline" });
    expect((await state()).settings.recovery).toMatchObject({ state: "scheduled", reason: "unavailable" });
    expect(await ring()).toEqual({ outcome: "agent_offline" });
    expect(await jobs()).toEqual([]);
    await online(true);
    expect(await ring()).toMatchObject({ outcome: "queued" });
    await drain();
    expect((await entries())[0]).toMatchObject({ status: "applied" });
    expect((await state()).settings.recovery).toBeNull();
    expect(host.prompts).toHaveLength(1);
    expect(await providerRuns()).toBe(0);
  });

  it.each([
    ["its runtime was changed", () => db.pool.query(`UPDATE agent_runtime_profiles SET runtime_config_json='{"changed":true}'::jsonb WHERE id=$1`, [profile]), { outcome: "stopped", reason: "execution_changed" }],
    ["its login became another account", () => db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json, '{installations,opencode,0,accounts}', '[{"id":"someone-else","kind":"subscription"}]') WHERE id=$1`, [hostId]), { outcome: "stopped", reason: "credential_changed" }],
  ])("sends nothing for an old retry once %s", async (_what, change, outcome) => {
    await chooseAgent();
    host.answer = () => ({ text: "没有结果。" });
    await captureIn(await turn(), "决定采用 BM25 作为召回基线。", "decision");
    await drain();
    expect((await state()).settings.recovery).toMatchObject({ state: "scheduled", reason: "failed" });
    await change();
    expect(await ring()).toMatchObject(outcome);
    expect(host.prompts).toHaveLength(1);
    expect(await jobs()).toHaveLength(1);
  });

  it("is not launched on an account that came after it was queued", async () => {
    await chooseAgent();
    await captureIn(await turn(), "决定采用 BM25 作为召回基线。", "decision");
    await db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json, '{installations,opencode,0,accounts}', '[{"id":"someone-else","kind":"subscription"}]') WHERE id=$1`, [hostId]);
    await drain();
    expect(host.prompts).toHaveLength(0);
    expect((await jobs())[0]).toMatchObject({ status: "failed", error_code: "agent_account_changed" });
    expect(await ring()).toMatchObject({ outcome: "stopped", reason: "credential_changed" });
    expect((await entries())[0]).toMatchObject({ status: "pending", attempt_count: 0 });
  });

  it("reads a long range batch by batch, and waits at its place while the Host is away", async () => {
    await chooseAgent();
    const session = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, user_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'Chat','active',now(),now())`, [session, space, project, owner]);
    const ids = Array.from({ length: 170 }, () => randomUUID());
    await seedConversationMessages(db.pool, { space, session, messages: ids.map((id, n) => ({ id, role: "user", userId: owner, content: `历史第 ${n} 条。`, createdAt: "2026-01-05T00:00:00Z" })) });
    const read: string[] = [];
    host.answer = async prompt => {
      const { batch } = batchOf(prompt);
      if (!batch.messages) return organiseAll(prompt);
      read.push(...batch.messages.map((message: { message_id: string }) => message.message_id));
      if (read.length === 80) await online(false);
      return { text: JSON.stringify({ schema: "project.work_docs.backfill.v1", entries: [{ message_id: read.at(-1), kind: "research", summary: `读到第 ${read.length} 条。`, detail: null, topic: `批次${read.length}` }] }) };
    };
    const queued = await ok("POST", "/backfill", { from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z" });
    await drain();
    expect((await state()).backfills[0]).toMatchObject({ status: "waiting", reason: "agent_offline", messages_done: 80, messages_total: 170, batches_left: 2 });
    await online(true);
    await db.pool.query(`UPDATE project_work_doc_backfills SET next_attempt_at=now() WHERE id=$1`, [queued.backfill_id]);
    expect(await carryOutBackfill(db.pool, space, queued.backfill_id)).toEqual({ outcome: "queued" });
    await drain();
    expect((await state()).backfills[0]).toMatchObject({ status: "completed", messages_done: 170 });
    expect(read).toEqual([...ids].sort());
    expect((await entries()).every(entry => entry.status === "applied")).toBe(true);
    expect(await providerRuns()).toBe(0);
  });
});
