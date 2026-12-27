import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import {checkpointWorkspaceRun} from '../src/modules/hosts/workspaceCheckpoints.js';
import { PgProjectRepository } from "../src/modules/projects/repository.js";
import { WorkContextService } from "../src/modules/runtimeContext/workContextService.js";
import { RetrievalProjectionService } from "../src/modules/retrieval/projectionService.js";
import { memoryRetrievalRegistry } from "../src/modules/memory/retrievalAdapter.js";
import { waitForBlockedBy } from "./support/lockWait.js";
import { PgProjectAgentRepository } from "../src/modules/projects/projectAgents.js";
import { RoomRosterService } from "../src/modules/rooms/rosterService.js";
import { PgRoomRosterRepository } from "../src/modules/rooms/rosterRepository.js";
import { PgConversationExecutionContextRepository } from "../src/modules/sessions/executionContextRepository.js";
import { canReadProject } from "../src/modules/projects/access.js";
import { contentDecisionFromDb } from "../src/modules/access/contentAccessQuery.js";
import { seedSpaceMember } from "./support/domainSeeds.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ServerConfig } from "../src/config.js";
import { loadRuntimeConfig } from "./support/runtimeConfig.js";
import { agentsModule } from "../src/modules/agents/index.js";
import { runsModule } from "../src/modules/runs/routeModule.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { sharedHostConnectionRegistry } from "../src/modules/hosts/connectionRegistry.js";
import { registerAgentRunHandler } from "../src/modules/runs/agentRunHandler.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { JobWorker } from "../src/modules/jobs/worker.js";
import { RuntimeContextPolicyRepository } from "../src/modules/policy/runtimeContextPolicyRepository.js";
import { ConversationInputService } from "../src/modules/sessions/conversationInputService.js";
import { ConversationExecutionContextService } from "../src/modules/sessions/executionContextService.js";
import { PgSessionRepository } from "../src/modules/sessions/repository.js";
import { RoomService } from "../src/modules/rooms/service.js";
import { delegatedFramingSummary } from "../src/modules/runs/contextTaint.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { resolveAgentDelegationToolBinding, runAgentRoomToolCall } from "../src/modules/runs/managedAgentDelegationTools.js";
import { syncBuiltinPrompts } from "../src/modules/prompts/builtins.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { ensureDefaultRuntimeProfile, seedAgentWithVersion, seedRoomManager, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { joinedInvocation, occurrences } from "./support/promptProvenance.js";
import { SyntheticAcpHost } from "./support/syntheticAcpHost.js";
import { resetTables } from "./support/resetTables.js";
import { seedSourceConnection, setSourceConnectionPolicy } from "./support/sourceConnectionSeed.js";
import { useTestDatabase } from "./support/testDatabase.js";

/**
 * Joined prompt-provenance acceptance: each conversation path is driven
 * through production — the chat route or Room service writes the message and
 * Run, the `agent_run` job handler executes it (Gateway Delivery, Invocation
 * Snapshot, ACP adapter, post-run settlement), and a synthetic Host daemon on
 * the connection registry records the ACP prompt it was actually sent.
 * `joinedInvocation` then checks one invocation's canonical current input,
 * Snapshot and prompt against each other.
 */
const db = useTestDatabase(import.meta.filename, { max: 4 });
const CATALOG_ROOT = resolve(process.cwd(), "..", "catalog");
const MANAGER_INSTRUCTION = "Answer as the provenance Agent.";
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]);
const imageBlock = { type: "image", data: PNG.toString("base64"), mimeType: "image/png" };
let home: string;
let config: ServerConfig;
let app: FastifyInstance | undefined;
let host: SyntheticAcpHost | undefined;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "rainver-prompt-provenance-"));
});
beforeEach(async () => {
  // One built-in Host per instance (uq_hosts_single_server).
  await resetTables(db.pool, ["spaces", "users", "hosts", "machines", "jobs"], { cascade: true });
});
afterEach(async () => {
  __setAuthIdentityForTests(null);
  host?.disconnect();
  host = undefined;
  await app?.close();
  app = undefined;
});
afterAll(async () => {
  if (home) await rm(home, { recursive: true, force: true });
});

/**
 * A Space with a Project, its owner, and an Agent running opencode on one
 * Host — the built-in one, or the owner's paired machine — whose installation
 * reports ACP image input, so an image is an authorized attachment.
 */
async function world(hostKind: "server" | "remote") {
  const space = randomUUID();
  const owner = randomUUID();
  const project = randomUUID();
  const agent = randomUUID();
  const hostId = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project });
  await db.pool.query(
    `INSERT INTO machines (id, owner_user_id, display_name, device_kind, created_at, updated_at)
     VALUES ($1, $2, 'Provenance machine', $3, now(), now())`,
    [hostId, hostKind === "remote" ? owner : null, hostKind === "remote" ? "desktop" : "server"],
  );
  await db.pool.query(
    `INSERT INTO hosts (id, owner_user_id, machine_id, name, kind, environment_kind, status,
       capabilities_json, last_heartbeat_at, created_at, updated_at)
     VALUES ($1, $2, $1, 'Provenance host', $3, $4, 'online', $5::jsonb, now(), now(), now())`,
    [hostId, hostKind === "remote" ? owner : null, hostKind, hostKind === "remote" ? "linux_native" : "server",
      JSON.stringify({ execution_workspaces:{version:2},runtimes: [], versions: {}, installations: { opencode: [{
        id: "managed:1.0.0", version: "1.0.0", logged_in: true, health_check_protocol: "acp",
        options: { config_options: [], prompt_capabilities: { image: true, embedded_context: false, resource_link: true } },
      }] } })],
  );
  const profileFor = (agentId: string) => ensureDefaultRuntimeProfile(db.pool, {
    agent: agentId, space, runtimeKey: "opencode", executionHostId: hostId,
    runtimeInstallation: "managed:1.0.0", workspaceMode: "managed",
  });
  await seedAgentWithVersion(db.pool, { space, owner, agent, version: randomUUID(), systemPrompt: MANAGER_INSTRUCTION, seedDefaultRuntimeProfile: false });
  const profile = await profileFor(agent);
  await new RuntimeContextPolicyRepository(db.pool).write({ spaceId: space, userId: owner }, "space", space, {
    base_version_id: null, policy: { constraints: {}, preferences: {} }, reason: "Synthetic acceptance policy",
  });
  config = loadRuntimeConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_INTERNAL_TOKEN: "internal-token", RAINVER_HOME: home });
  host = new SyntheticAcpHost(sharedHostConnectionRegistry, hostId).connect();
  const upload = async () => {
    const media = await new ConversationInputService(db.pool, config).uploadImage({
      spaceId: space, userId: owner, filename: "diagram.png", mediaType: "image/png", stream: Readable.from([PNG]),
    });
    return { kind: "image" as const, media_id: media.media_id, filename: media.filename, media_type: "image/png" as const, byte_size: media.byte_size };
  };
  const handlers = new JobHandlerRegistry();
  registerAgentRunHandler(handlers, config, settleRunBehindJob);
  const worker = new JobWorker(new PgJobQueueRepository(db.pool, settleRunBehindJob), handlers, "prompt-provenance", ["agent_run"], 0);
  /** Works the queued `agent_run` jobs, oldest first, until this Run has executed. */
  const execute = async (runId: string) => {
    for (let job = 0; job < 5 && !host!.promptsFor(runId).length; job += 1) {
      const worked = await worker.processOne();
      const state = (await db.pool.query("SELECT status,error_json,error_message FROM runs WHERE id=$1", [runId])).rows[0];
      expect(worked, JSON.stringify(state)).toMatchObject({ status: "completed" });
      if (["succeeded","failed","cancelled"].includes(state.status)) break;
    }
    return (await db.pool.query<{ status: string }>(`SELECT status,error_json,error_message FROM runs WHERE id = $1`, [runId])).rows[0]!;
  };
  return { space, owner, project, agent, profile, hostId, identity: { spaceId: space, userId: owner }, profileFor, upload, execute, work:()=>worker.processOne() };
}

async function directChatWorld() {
  const w = await world("server");
  app = buildModuleServer(config, [agentsModule, runsModule]);
  __setAuthIdentityForTests(w.identity);
  const send = async (payload: Record<string, unknown>) => {
    const response = await app!.inject({ method: "POST", url: `/api/v1/agents/${w.agent}/chat`, payload, headers: { "idempotency-key": randomUUID() } });
    expect(response.statusCode, response.body).toBe(202);
    return response.json().data as { run_id: string; session_id: string; user_message_id: string };
  };
  return { ...w, send };
}

/**
 * The Project's mainline Room with the Agent as its manager and a specialist
 * on the roster, and one Conversation initialized on the world's Host. The
 * manager is seated with `seedRoomManager` rather than provisioning the
 * system Assistant: the subject here is what the turn delivers, not who the
 * Room's manager is.
 */
async function roomWorld(hostKind: "server" | "remote") {
  const w = await world(hostKind);
  await syncBuiltinPrompts(db.pool, CATALOG_ROOT);
  const specialist = randomUUID();
  await seedAgentWithVersion(db.pool, { space: w.space, owner: w.owner, agent: specialist, version: randomUUID(), name: "Reviewer", systemPrompt: "Review what you are asked to.", seedDefaultRuntimeProfile: false });
  await w.profileFor(specialist);
  const room = (await db.pool.query<{ id: string }>(`SELECT id FROM rooms WHERE project_id = $1 AND is_mainline`, [w.project])).rows[0]!.id;
  await seedRoomManager(db.pool, { space: w.space, room, agent: w.agent });
  await db.pool.query(
    `INSERT INTO room_agent_members (id, space_id, room_id, agent_id, role, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'member', 'active', now(), now())`,
    [randomUUID(), w.space, room, specialist],
  );
  const conversation = await new PgSessionRepository(db.pool).createRoomConversation({
    space_id: w.space, room_id: room, project_id: w.project, project_folder_id: null, title: "Provenance", metadata: {},
  });
  await new ConversationExecutionContextService(db.pool).initialize(w.identity, conversation.id, {
    selection: { execution_host_id: w.hostId, primary: { kind: "managed" } },
    runtime: { agent_id: w.agent, runtime_profile_id: w.profile, runtime_key: "opencode", runtime_installation: "managed:1.0.0" },
  });
  const rooms = new RoomService(config, db.pool);
  const send = (input: Parameters<RoomService["sendMessage"]>[3]) => rooms.sendMessage(w.identity, room, conversation.id, input);
  /**
   * A Project Folder on the Host, attached to the Conversation, holding the
   * person's unsaved draft of one file: the attachable text resource.
   */
  const draftResource = async (relativePath: string, content: string) => {
    const folder = randomUUID();
    const location = randomUUID();
    await db.pool.query(
      `INSERT INTO project_folders (id, space_id, project_id, name, status, created_by_user_id, kind, is_primary, protected, system_managed, created_at, updated_at)
       VALUES ($1, $2, $3, 'Release notes', 'active', $4, 'code', false, false, false, now(), now())`,
      [folder, w.space, w.project, w.owner],
    );
    await db.pool.query(
      `INSERT INTO workspace_locations (id, space_id, project_folder_id, execution_host_id, execution_host_kind, execution_ready, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, true, 'active', now(), now())`,
      [location, w.space, folder, w.hostId, hostKind],
    );
    await new ConversationExecutionContextService(db.pool).mutateAttachment(w.identity, conversation.id, {
      action: "attach", mutation_id: randomUUID(), project_folder_id: folder, workspace_location_id: location, access_mode: "read",
    });
    const draft = randomUUID();
    const sha256 = createHash("sha256").update(content).digest("hex");
    const byteSize = Buffer.byteLength(content);
    await db.pool.query(
      `INSERT INTO project_file_drafts (id, space_id, project_id, project_folder_id, workspace_location_id, owner_user_id,
         target_kind, relative_path, base_exists, base_sha256, content, content_sha256, byte_size, version, created_at, updated_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'existing', $7, true, NULL, $8, $9, $10, 1, now(), now(), now() + interval '1 day')`,
      [draft, w.space, w.project, folder, location, w.owner, relativePath, content, sha256, byteSize],
    );
    return {
      kind: "input_resource" as const, source_state: "draft" as const, draft_id: draft, draft_version: 1,
      content_sha256: sha256, display_name: relativePath, media_type: "text/markdown", byte_size: byteSize,
    };
  };
  return { ...w, specialist, room, conversation, rooms, send, draftResource };
}

describe("joined prompt provenance: direct chat", () => {
  it("delivers a fresh turn and its authorized image once, then resumes the session with only the next message", async () => {
    const w = await directChatWorld();
    const first = await w.send({ message: "Describe the attached diagram.", input_parts: [await w.upload()] });
    expect(await w.execute(first.run_id)).toMatchObject({ status: "succeeded" });

    const opened = await joinedInvocation(db.pool, host!, first.run_id);
    expect(opened.current.ref).toEqual({ type: "message", id: first.user_message_id });
    expect(opened.acp.sessionMethod).toBe("session/new");
    // A fresh session opens with the Agent's standing instruction, once, before the message.
    expect(opened.deliveredContents.filter((content) => content === MANAGER_INSTRUCTION)).toHaveLength(1);
    expect(opened.snapshot.sourceRefs.filter((ref) => ref.type === "agent_version")).toHaveLength(1);
    // The image bytes arrive in exactly one native ACP block.
    expect(opened.attachments).toEqual([imageBlock]);
    expect(occurrences(opened.text, PNG.toString("base64"))).toBe(0);

    const second = await w.send({ message: "Now list its labels.", session_id: first.session_id });
    expect(await w.execute(second.run_id)).toMatchObject({ status: "succeeded" });

    const resumed = await joinedInvocation(db.pool, host!, second.run_id);
    expect(resumed.current.ref).toEqual({ type: "message", id: second.user_message_id });
    // The vendor session holds the conversation: it is resumed, and sent the
    // new message verbatim — no standing items, no earlier turn, no earlier image.
    expect(resumed.acp).toMatchObject({ sessionMethod: "session/resume", sessionId: opened.acp.sessionId });
    expect(resumed.delivery.blocks).toHaveLength(1);
    expect(resumed.currentUserContent).toBe("Now list its labels.");
    expect(occurrences(resumed.text, "Describe the attached diagram.")).toBe(0);
    expect(resumed.attachments).toEqual([]);
    expect(resumed.snapshot.sourceRefs).not.toContainEqual({ type: "message", id: first.user_message_id });
    expect(resumed.snapshot.sourceRefs.filter((ref) => ref.type === "agent_version")).toHaveLength(0);
  });

  it.each([
    { kind: "captioned", content: "Summarize this screenshot." },
    { kind: "image-only", content: "" },
  ])("retries a $kind direct turn with the same canonical input", async ({ content }) => {
    const w = await directChatWorld();
    host!.answer = () => ({ error: "Synthetic runtime failure" });
    const failed = await w.send({ message: content, input_parts: [await w.upload()] });
    expect(await w.execute(failed.run_id)).toMatchObject({ status: "failed" });
    const original = await joinedInvocation(db.pool, host!, failed.run_id);

    host!.answer = () => ({ text: "Done." });
    const response = await app!.inject({
      method: "POST", url: `/api/v1/agents/${w.agent}/chat/retry`,
      headers: { "idempotency-key": randomUUID() }, payload: { run_id: failed.run_id },
    });
    expect(response.statusCode, response.body).toBe(202);
    const retry = response.json().data as { run_id: string; user_message_id: string; retry_of_run_id: string };
    expect(retry).toMatchObject({ user_message_id: failed.user_message_id, retry_of_run_id: failed.run_id });
    expect(await w.execute(retry.run_id)).toMatchObject({ status: "succeeded" });

    const retried = await joinedInvocation(db.pool, host!, retry.run_id);
    // The same canonical message is the retry's own current input — its own
    // Delivery and Snapshot, the message once, its image hydrated once.
    expect(retried.current.ref).toEqual({ type: "message", id: failed.user_message_id });
    expect(retried.current.text).toBe(content);
    expect(retried.currentUserContent).toBe(original.currentUserContent);
    expect(retried.currentUserContent).toContain('"display_name":"diagram.png"');
    expect(retried.delivery.id).not.toBe(original.delivery.id);
    expect(retried.snapshot.sourceRefs.filter((ref) => ref.type === "message")).toEqual([{ type: "message", id: failed.user_message_id }]);
    expect(retried.attachments).toEqual([imageBlock]);
    // It continues the session the failed turn opened. That turn never landed,
    // so the session is not known to hold the standing items: they are sent
    // again, once — and the failed prompt itself is not replayed.
    expect(retried.acp).toMatchObject({ sessionMethod: "session/resume", sessionId: original.acp.sessionId });
    expect(retried.deliveredContents.filter((content) => content === MANAGER_INSTRUCTION)).toHaveLength(1);
    expect(retried.delivery.blocks).toHaveLength(original.delivery.blocks.length);
  });
});

describe("joined prompt provenance: Room", () => {
  it("delivers a Room turn's message, image and file descriptor once, after the recipient's instruction", async () => {
    const w = await roomWorld("server");
    const draftBody = "# Release notes\nDraft body the runtime reads lazily.\n";
    const sent = await w.send({
      content: "Plan the release from this board.",
      input_parts: [await w.upload(), await w.draftResource("NOTES.md", draftBody)],
    });
    const runId = sent.run_ids[0]!;
    expect(await w.execute(runId)).toMatchObject({ status: "succeeded" });

    const turn = await joinedInvocation(db.pool, host!, runId);
    expect(turn.current.ref).toEqual({ type: "message", id: sent.message.id });
    expect(turn.acp.sessionMethod).toBe("session/new");
    // A fresh session gets the standing items once — the Agent's instruction
    // and its Room identity — then the recipient instruction, then the
    // message itself, last; the image is hydrated once.
    const kinds = (type: string) => turn.snapshot.sourceRefs.filter((ref) => ref.type === type);
    expect(kinds("agent_version")).toHaveLength(1);
    expect(kinds("run_group_agent_identity")).toHaveLength(1);
    expect(kinds("room_recipient_instruction")).toHaveLength(1);
    expect(turn.deliveredContents.filter((content) => content === MANAGER_INSTRUCTION)).toHaveLength(1);
    expect(turn.delivery.blocks.map((block) => block.semantic_role).slice(-2)).toEqual(["user_input", "user_input"]);
    // The draft's immutable descriptor is part of the canonical current input
    // and reaches the runtime once, in the current block; the ACP edge adds
    // its resource link but no second descriptor, and never the draft body.
    const resource = (await db.pool.query<{ id: string }>(
      `SELECT id FROM conversation_input_resources WHERE message_id = $1`, [sent.message.id],
    )).rows[0]!.id;
    expect(turn.currentUserContent.startsWith("Plan the release from this board.\n\n[Attached immutable input resources]")).toBe(true);
    expect(occurrences(turn.text, "[Attached immutable input resources]")).toBe(1);
    expect(occurrences(turn.text, `"resource_id":"${resource}"`)).toBe(1);
    expect(occurrences(turn.text, "Draft body the runtime reads lazily.")).toBe(0);
    expect(turn.attachments).toEqual([imageBlock, {
      type: "resource_link", uri: `rainver:conversation-input-resource:${resource}`,
      name: "NOTES.md", mimeType: "text/markdown", size: Buffer.byteLength(draftBody),
    }]);

    const next = await w.send({ content: "Which step is riskiest?" });
    // A pending read-only mount checkpoint parks the Job without failing the Run.
    expect(await w.work()).toMatchObject({status:'deferred'});
    expect(host!.promptsFor(next.run_ids[0]!)).toHaveLength(0);
    expect((await db.pool.query('SELECT status FROM runs WHERE id=$1',[next.run_ids[0]])).rows[0].status).not.toBe('failed');
    await checkpointWorkspaceRun(db.pool,runId,w.space,sharedHostConnectionRegistry,config.workspaceRoot);
    // Advance the queued retry after the checkpoint owner has settled the obligation.
    await db.pool.query("UPDATE jobs SET scheduled_at=now()-interval '1 second' WHERE job_type='agent_run' AND payload_json->>'run_id'=$1 AND status='pending'",[next.run_ids[0]]);
    const nextResult=await w.execute(next.run_ids[0]!);
    expect(nextResult,JSON.stringify(nextResult)).toMatchObject({ status: "succeeded" });
    const resumed = await joinedInvocation(db.pool, host!, next.run_ids[0]!);
    // The deferral happened before admission. The next turn resumes the
    // current session with just its own input and no supervisor retry envelope.
    expect(resumed.acp).toMatchObject({ sessionMethod: "session/resume", sessionId: turn.acp.sessionId });
    expect(resumed.snapshot.sourceRefs).toEqual([{ type: "message", id: next.message.id }]);
    expect(resumed.deliveredContents).toEqual(["Which step is riskiest?"]);
    expect(occurrences(resumed.text, "Plan the release from this board.")).toBe(0);
    expect(resumed.attachments).toEqual([]);
  });

  it.each([
    { kind: "captioned", content: "Draft the launch email from this mockup." },
    { kind: "image-only", content: "" },
  ])("retries a $kind Room turn with the same message and image once", async ({ content }) => {
    const w = await roomWorld("server");
    host!.answer = () => ({ error: "Synthetic runtime failure" });
    const sent = await w.send({ content, input_parts: [await w.upload()] });
    expect(await w.execute(sent.run_ids[0]!)).toMatchObject({ status: "failed" });
    const original = await joinedInvocation(db.pool, host!, sent.run_ids[0]!);

    host!.answer = () => ({ text: "Drafted." });
    const retried = await w.rooms.retryMessage(w.identity, w.room, w.conversation.id, { run_id: sent.run_ids[0]! });
    const retryRunId = retried.run_ids[0]!;
    expect(await w.execute(retryRunId)).toMatchObject({ status: "succeeded" });
    const retry = await joinedInvocation(db.pool, host!, retryRunId);
    // The retry reuses the person's message rather than posting a new one: it
    // is the retry's current input, delivered once with its image once, and
    // the session the failed turn opened is continued.
    expect(retried.user_message_id).toBe(sent.message.id);
    expect(retry.current.ref).toEqual({ type: "message", id: sent.message.id });
    expect(retry.delivery.id).not.toBe(original.delivery.id);
    expect(retry.snapshot.sourceRefs.filter((ref) => ref.type === "message")).toEqual([{ type: "message", id: sent.message.id }]);
    expect(retry.current.text).toBe(content);
    expect(retry.currentUserContent).toBe(original.currentUserContent);
    expect(retry.currentUserContent).toContain('"display_name":"diagram.png"');
    expect(original.attachments).toEqual([imageBlock]);
    expect(retry.attachments).toEqual([imageBlock]);
    expect(retry.acp).toMatchObject({ sessionMethod: "session/resume", sessionId: original.acp.sessionId });
    expect(retry.deliveredContents.filter((content) => content === MANAGER_INSTRUCTION)).toHaveLength(1);
  });

  it.each([
    { kind: "released to this Agent", consent: {}, delivered: true },
    { kind: "locked to another Agent", consent: { allowed_agent_ids: [randomUUID()] }, delivered: false },
  ])("sends a fresh Room session the Project goal only while its Brief's Source is $kind", async ({ consent, delivered }) => {
    const w = await roomWorld("server");
    const goal = "Ship the embargoed launch plan";
    const connection = await seedSourceConnection(db.pool, { spaceId: w.space, ownerUserId: w.owner, consent });
    const brief = randomUUID();
    await db.pool.query(
      `INSERT INTO project_brief_versions (id,space_id,project_id,version,goal,project_status,source_refs_json,status,published_at,created_by_user_id,created_at)
       VALUES ($1,$2,$3,'v1',$4,'active',$5::jsonb,'published',now(),$6,now())`,
      [brief, w.space, w.project, goal, JSON.stringify([{ source_type: "project", source_id: w.project, source_connection_id: connection }]), w.owner],
    );
    await db.pool.query("UPDATE projects SET active_brief_version_id=$2 WHERE id=$1", [w.project, brief]);
    const sent = await w.send({ content: "What are we shipping?" });
    const runId = sent.run_ids[0]!;
    expect(await w.execute(runId)).toMatchObject({ status: "succeeded" });
    const turn = await joinedInvocation(db.pool, host!, runId);
    expect(turn.acp.sessionMethod).toBe("session/new");
    // What the Host was actually sent, and what the Snapshot says was delivered, agree.
    expect(occurrences(turn.text, goal)).toBe(delivered ? 1 : 0);
    expect(turn.snapshot.sourceRefs.some((ref) => ref.type === "project_brief_version")).toBe(delivered);
  });

  it.each([
    { kind: "still released", revoke: false },
    { kind: "withdrawn from this Agent", revoke: true },
  ])("resumes a Room session holding the Project goal only while its Brief's Source is $kind", async ({ revoke }) => {
    const w = await roomWorld("server");
    const goal = "Ship the embargoed launch plan";
    const connection = await seedSourceConnection(db.pool, { spaceId: w.space, ownerUserId: w.owner });
    const brief = randomUUID();
    await db.pool.query(
      `INSERT INTO project_brief_versions (id,space_id,project_id,version,goal,project_status,source_refs_json,status,published_at,created_by_user_id,created_at)
       VALUES ($1,$2,$3,'v1',$4,'active',$5::jsonb,'published',now(),$6,now())`,
      [brief, w.space, w.project, goal, JSON.stringify([{ source_type: "project", source_id: w.project, source_connection_id: connection }]), w.owner],
    );
    await db.pool.query("UPDATE projects SET active_brief_version_id=$2 WHERE id=$1", [w.project, brief]);
    const first = (await w.send({ content: "What are we shipping?" })).run_ids[0]!;
    expect(await w.execute(first)).toMatchObject({ status: "succeeded" });
    const opened = await joinedInvocation(db.pool, host!, first);
    expect(opened.acp.sessionMethod).toBe("session/new");
    expect(occurrences(opened.text, goal)).toBe(1);

    if (revoke) await setSourceConnectionPolicy(db.pool, connection, {
      spaceId: w.space, ownerUserId: w.owner, consent: { allowed_agent_ids: [w.specialist] },
    });
    const next = (await w.send({ content: "And who signs it off?" })).run_ids[0]!;
    if (!revoke) {
      // Still released: the session that holds the goal continues, sent only the new message.
      expect(await w.execute(next)).toMatchObject({ status: "succeeded" });
      const resumed = await joinedInvocation(db.pool, host!, next);
      expect(resumed.acp).toMatchObject({ sessionMethod: "session/resume", sessionId: opened.acp.sessionId });
      expect(resumed.deliveredContents).toEqual(["And who signs it off?"]);
      expect(occurrences(resumed.text, goal)).toBe(0);
      return;
    }
    // Withdrawn: the held session is never resumed or replayed into; the turn
    // fails before dispatch and only that session is retired.
    expect(await w.execute(next)).toMatchObject({ status: "failed" });
    expect(host!.promptsFor(next)).toEqual([]);
    const thread = (await db.pool.query<{ vendor_session_id: string | null; retired_vendor_session_ids: string[] }>(
      "SELECT vendor_session_id,retired_vendor_session_ids FROM host_threads WHERE session_id=$1 AND agent_id=$2",
      [w.conversation.id, w.agent],
    )).rows;
    expect(thread).toEqual([{ vendor_session_id: null, retired_vendor_session_ids: [opened.acp.sessionId] }]);
    // The next turn opens a fresh session without the withheld goal.
    const fresh = (await w.send({ content: "Start over, please." })).run_ids[0]!;
    expect(await w.execute(fresh)).toMatchObject({ status: "succeeded" });
    const reopened = await joinedInvocation(db.pool, host!, fresh);
    expect(reopened.acp.sessionMethod).toBe("session/new");
    expect(reopened.acp.sessionId).not.toBe(opened.acp.sessionId);
    expect(occurrences(reopened.text, goal)).toBe(0);
    expect(reopened.snapshot.sourceRefs.some((ref) => ref.type === "project_brief_version")).toBe(false);
  });

  it("delegates with the child's own request, never the parent's message or attachment", async () => {
    const w = await roomWorld("server");
    let childRunId: string | null = null;
    host!.answer = async (prompt) => {
      const caller = await new PgRunRepository(db.pool).getAgentRun(w.space, prompt.runId);
      if (caller?.agent_id !== w.agent || caller.delegation_id) return { text: "Reviewed." };
      // The manager calls `agent.delegate` mid-turn, as its work surface would.
      const binding = (await resolveAgentDelegationToolBinding(config, caller, { pool: db.pool }))!;
      const delegated = (await runAgentRoomToolCall({
        id: randomUUID(), name: "agent.delegate",
        arguments_json: JSON.stringify({ workspace_access: "read", target_agent_id: w.specialist, instruction: "Check the release checklist for gaps." }),
      }, binding, caller)).modelResult as { ok: boolean; child_run_id: string };
      expect(delegated.ok).toBe(true);
      childRunId = delegated.child_run_id;
      return { text: "I asked the Reviewer." };
    };
    const sent = await w.send({ content: "Get the release checklist reviewed.", input_parts: [await w.upload()] });
    expect(await w.execute(sent.run_ids[0]!)).toMatchObject({ status: "succeeded" });
    const parent = await joinedInvocation(db.pool, host!, sent.run_ids[0]!);
    expect(parent.current.ref).toEqual({ type: "message", id: sent.message.id });
    expect(parent.attachments).toEqual([imageBlock]);
    expect(childRunId).not.toBeNull();
    expect(await w.execute(childRunId!)).toMatchObject({ status: "succeeded" });

    const child = await joinedInvocation(db.pool, host!, childRunId!);
    // The child inherits the parent's chat-turn record but answers its own
    // Run request: the person's message is not its input, is not delivered,
    // and its image is not hydrated into the child's prompt.
    expect(recordOf(recordOf(child.run.model_override_json).chat_turn).user_message_id).toBe(sent.message.id);
    expect(child.current.ref).toEqual({ type: "run_request", id: childRunId });
    expect(child.snapshot.sourceRefs.filter((ref) => ref.type === "message")).toEqual([]);
    expect(occurrences(child.text, "Get the release checklist reviewed.")).toBe(0);
    expect(child.attachments).toEqual([]);
    // A restricted child gets its own instruction. The actual Gateway
    // summary must qualify as framing even when the parent had an image.
    expect(child.run.has_context_taint).toBe(true);
    expect(child.run.context_taint_json).toEqual(delegatedFramingSummary(w.owner));
    // Its own instruction once: the Run request already carries it, so it is
    // not acquired again as a separate task instruction.
    expect(occurrences(child.text, "Check the release checklist for gaps.")).toBe(1);
    expect(child.acp.sessionMethod).toBe("session/new");
    expect(child.deliveredContents.filter((content) => content === "Review what you are asked to.")).toHaveLength(1);
    expect(child.deliveredContents.filter((content) => content === MANAGER_INSTRUCTION)).toHaveLength(0);
  });

  it("writes a summary handoff from its own request into the live session", async () => {
    const w = await roomWorld("remote");
    const sent = await w.send({ content: "Start the refactor from this sketch.", input_parts: [await w.upload()] });
    expect(await w.execute(sent.run_ids[0]!)).toMatchObject({ status: "succeeded" });
    const turn = await joinedInvocation(db.pool, host!, sent.run_ids[0]!);
    await w.rooms.summarizeAgentContext(w.identity, w.room, w.agent);
    const handoffRun = (await db.pool.query<{ id: string }>(
      `SELECT id FROM runs WHERE session_id = $1 AND model_override_json->'chat_turn'->>'kind' = 'handoff'`, [w.conversation.id],
    )).rows[0]!.id;
    expect(await w.execute(handoffRun)).toMatchObject({ status: "succeeded" });
    const handoff = await joinedInvocation(db.pool, host!, handoffRun);
    // The handoff names the Conversation's summary-request message as its
    // chat turn, but its current input is its own Run request: no message is
    // delivered or hydrated, and the earlier turn's image is not replayed.
    const requestMessage = recordOf(recordOf(handoff.run.model_override_json).chat_turn).user_message_id;
    expect(typeof requestMessage).toBe("string");
    expect(handoff.current.ref).toEqual({ type: "run_request", id: handoffRun });
    expect(handoff.snapshot.sourceRefs).toEqual([{ type: "run_request", id: handoffRun }]);
    expect(handoff.deliveredContents).toEqual([handoff.run.prompt]);
    expect(handoff.attachments).toEqual([]);
    expect(occurrences(handoff.text, "Start the refactor from this sketch.")).toBe(0);
    // Into the live session, which already holds the standing items.
    expect(handoff.acp).toMatchObject({ sessionMethod: "session/resume", sessionId: turn.acp.sessionId });
  });
});

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}


it("executes an owner-authorized reused Agent for a B-only member without A context or vendor-session reuse", async () => {
  const w = await roomWorld("server");
  await db.pool.query("UPDATE spaces SET type='team' WHERE id=$1", [w.space]);
  await db.pool.query("UPDATE agents SET access_project_id=$2,role_instruction='SECRET_A_ROLE',description='SECRET_A_DESCRIPTION' WHERE id=$1", [w.agent, w.project]);
  await db.pool.query("UPDATE agent_versions SET system_prompt='SECRET_A_SYSTEM',context_policy_json=$2::jsonb WHERE agent_id=$1", [w.agent, JSON.stringify({text: "SECRET_A_POLICY"})]);
  await db.pool.query(`INSERT INTO memory_entries (id,space_id,scope_type,memory_type,content,status,created_at,updated_at,
    owner_user_id,agent_id,sensitivity_level,access_level,namespace,title,visibility,confidence,importance,version,access_count)
    VALUES ($1,$2,'agent','persona','SECRET_A_PERSONA','active',now(),now(),$3,$4,'normal','full','agent.default','persona','private',1,0.5,1,0)`,
    [randomUUID(), w.space, w.owner, w.agent]);
  const original = await w.send({content: "SECRET_A_HISTORY", input_parts: [await w.upload()]});
  expect(await w.execute(original.run_ids[0]!)).toMatchObject({status: "succeeded"});
  const source = await joinedInvocation(db.pool, host!, original.run_ids[0]!);
  expect(source.text).toContain("SECRET_A_PERSONA");
  expect(source.text).toContain("SECRET_A_SYSTEM");

  const userB = randomUUID(), projectB = randomUUID();
  const identityB = {spaceId: w.space, userId: userB};
  await seedSpaceMember(db.pool, {space: w.space, user: userB});
  await db.pool.query("INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'B','active',now(),now())", [projectB, w.space, userB]);
  await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'member','active',now(),now())", [randomUUID(), w.space, projectB, w.owner]);
  const roomB = (await w.rooms.createRoom(identityB, {project_id: projectB, title: "B only"})).room.id;
  const roster = new RoomRosterService(db.pool);
  await roster.inviteUser(identityB, roomB, {user_id: w.owner});
  const manager = randomUUID();
  await seedAgentWithVersion(db.pool, {space: w.space, owner: userB, agent: manager, version: randomUUID(), systemPrompt: "B manager", seedDefaultRuntimeProfile: false});
  const managerProfile = await w.profileFor(manager);
  await seedRoomManager(db.pool, {space: w.space, room: roomB, agent: manager});
  const conversationB = await new PgSessionRepository(db.pool).createRoomConversation({space_id: w.space,room_id:roomB,project_id:projectB,project_folder_id:null,title:"B conversation",metadata:{}});
  const execution = new ConversationExecutionContextService(db.pool);
  const selection = {execution_host_id:w.hostId,primary:{kind:"managed" as const}};
  // Initialize before the specialist joins; a dynamic add must work too.
  await execution.initialize(identityB, conversationB.id, {selection, runtime:{agent_id:manager,runtime_profile_id:managerProfile,runtime_key:"opencode",runtime_installation:"managed:1.0.0"}});
  expect(await canReadProject(db.pool, w.space, w.project, userB)).toBe(false);
  expect(await contentDecisionFromDb(db.pool, identityB, "agent", w.agent)).toBe("deny");
  expect((await new PgRoomRosterRepository(db.pool).listAgentCandidates({space_id:w.space,user_id:w.owner,room_id:roomB,limit:100,offset:0})).items.find(a=>a.agent_id===w.agent)).toMatchObject({private:true});
  await expect(roster.addExistingAgent(w.identity,roomB,{agent_id:w.agent})).rejects.toMatchObject({statusCode:409,responseBody:{code:"private_agent_share_confirmation_required"}});
  // A membership change commits while add waits for the same Room lock.
  // Consent to the old displayed audience cannot silently cover the newcomer.
  const newcomer = randomUUID();
  await seedSpaceMember(db.pool,{space:w.space,user:newcomer});
  await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'member','active',now(),now())",[randomUUID(),w.space,projectB,newcomer]);
  const holder = await db.pool.connect();
  await holder.query("BEGIN");
  const pid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  await holder.query("SELECT id FROM rooms WHERE id=$1 FOR UPDATE",[roomB]);
  const pending = roster.addExistingAgent(w.identity,roomB,{agent_id:w.agent,confirm_room_share:true,share_private_with_member_ids:[userB]}).then(()=>null,error=>error);
  try {
    await waitForBlockedBy(db.pool,pid);
    await holder.query("INSERT INTO room_user_members(id,space_id,room_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'member','active',now(),now())",[randomUUID(),w.space,roomB,newcomer]);
    await holder.query("COMMIT");
  } finally { await holder.query("ROLLBACK"); holder.release(); }
  expect(await pending).toMatchObject({statusCode:409,responseBody:{code:"private_agent_share_confirmation_required"}});
  await roster.addExistingAgent(w.identity,roomB,{agent_id:w.agent,confirm_room_share:true,share_private_with_member_ids:[userB,newcomer]});
  const entry = await new PgProjectAgentRepository(db.pool).get({spaceId:w.space,userId:userB,projectId:projectB,agentId:w.agent});
  expect(entry).toMatchObject({room_only:true,description:null});
  expect(entry?.rooms.map(room=>room.room_id)).toEqual([roomB]);
  await execution.initialize(identityB, conversationB.id, {participants_revision:(await execution.preview(identityB,conversationB.id)).summary.participants_revision,participant_changes:[{agent_id:w.agent,participating:true}],selection,runtime:{agent_id:w.agent,runtime_profile_id:w.profile,runtime_key:"opencode",runtime_installation:"managed:1.0.0"}});
  const sendB = (content:string) => w.rooms.sendMessage(identityB,roomB,conversationB.id,{content,recipient_segments:[{recipient_agent_ids:[w.agent],content}]});
  const posted = await sendB("Only work on B.");
  const executed = await w.execute(posted.run_ids[0]!);
  expect(executed, JSON.stringify(executed)).toMatchObject({status:"succeeded"});
  const target = await joinedInvocation(db.pool,host!,posted.run_ids[0]!);
  expect(target.acp.sessionMethod).toBe("session/new");
  expect(target.acp.sessionId).not.toBe(source.acp.sessionId);
  expect(target.text).not.toContain("SECRET_A_");
  expect(target.attachments).toEqual([]);
  expect(target.snapshot.sourceRefs.some(ref=>ref.type==="agent_version")).toBe(false);
  // A second B turn resumes B, while the original A session resumes A.
  const nextB = await sendB("Continue B.");
  expect(await w.execute(nextB.run_ids[0]!)).toMatchObject({status:"succeeded"});
  const continuedB = await joinedInvocation(db.pool,host!,nextB.run_ids[0]!);
  expect(continuedB.acp).toMatchObject({sessionMethod:"session/resume",sessionId:target.acp.sessionId});
  const nextA = await w.send({content:"Continue A."});
  expect(await w.execute(nextA.run_ids[0]!)).toMatchObject({status:"succeeded"});
  expect((await joinedInvocation(db.pool,host!,nextA.run_ids[0]!)).acp).toMatchObject({sessionMethod:"session/resume",sessionId:source.acp.sessionId});
  // The owner reads A and B; automatic retrieval must still stay in B.
  const projection = new RetrievalProjectionService(db.pool,memoryRetrievalRegistry);
  for (const [projectId,marker] of [[w.project,"SECRET_A_RETRIEVAL"],[projectB,"VISIBLE_B_MEMORY"]]) {
    const memoryId = randomUUID();
    await db.pool.query(`INSERT INTO memory_entries (id,space_id,project_id,scope_type,memory_type,content,status,created_at,updated_at,
      owner_user_id,sensitivity_level,access_level,namespace,title,visibility,confidence,importance,version,access_count)
      VALUES($1,$2,$3,'project','semantic',$4,'active',now(),now(),$5,'normal','full','project.default','Retrieval boundary','space_shared',1,0.5,1,0)`,
      [memoryId,w.space,projectId,`Retrieval boundary facts ${marker}`,w.owner]);
    await projection.reindex(w.space,"memory_entry",memoryId);
  }
  await new WorkContextService(db.pool).setRoomConversationRetrievalSwitch(w.identity,conversationB.id,{enabled:true,preferred_domains:["memory"]});
  const retrieved = await w.rooms.sendMessage(w.identity,roomB,conversationB.id,{content:"Retrieval boundary facts?",recipient_segments:[{recipient_agent_ids:[w.agent],content:"Retrieval boundary facts?"}]});
  expect(await w.execute(retrieved.run_ids[0]!)).toMatchObject({status:"succeeded"});
  const scoped = await joinedInvocation(db.pool,host!,retrieved.run_ids[0]!);
  expect(scoped.text).toContain("VISIBLE_B_MEMORY");
  expect(scoped.text).not.toContain("SECRET_A_");
  // Mainline-style enrollment creates no Agent grant. The owner can confirm
  // the new exact audience without removing the Agent or disturbing its thread.
  const laterMember = randomUUID();
  await seedSpaceMember(db.pool,{space:w.space,user:laterMember});
  await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'member','active',now(),now())",[randomUUID(),w.space,projectB,laterMember]);
  await db.pool.query("INSERT INTO room_user_members(id,space_id,room_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'member','active',now(),now())",[randomUUID(),w.space,roomB,laterMember]);
  const contexts = new PgConversationExecutionContextRepository(db.pool);
  const visibleB = (await contexts.getVisibleSession(identityB,conversationB.id))!;
  expect(await contexts.canAgentParticipate(visibleB,w.agent,laterMember)).toBe(false);
  const threadBefore = (await db.pool.query("SELECT id,vendor_session_id FROM host_threads WHERE session_id=$1 AND agent_id=$2 AND status='active'",[conversationB.id,w.agent])).rows;
  await roster.addExistingAgent(w.identity,roomB,{agent_id:w.agent,confirm_room_share:true,share_private_with_member_ids:[userB,newcomer,laterMember]});
  expect(await contexts.canAgentParticipate(visibleB,w.agent,laterMember)).toBe(true);
  expect((await db.pool.query("SELECT id,vendor_session_id FROM host_threads WHERE session_id=$1 AND agent_id=$2 AND status='active'",[conversationB.id,w.agent])).rows).toEqual(threadBefore);
  // Grants require the current owner to retain live management, even when
  // that owner is different from the executing user and the Room owner.
  await db.pool.query("UPDATE agents SET owner_user_id=$2 WHERE id=$1", [w.agent, newcomer]);
  expect(await contexts.canAgentParticipate(visibleB,w.agent,userB)).toBe(false);
  await db.pool.query("UPDATE agents SET owner_user_id=$2 WHERE id=$1", [w.agent, w.owner]);
  await db.pool.query("UPDATE space_memberships SET status='removed' WHERE space_id=$1 AND user_id=$2", [w.space,w.owner]);
  expect(await contexts.canAgentParticipate(visibleB,w.agent,userB)).toBe(false);
  await db.pool.query("UPDATE space_memberships SET status='active',role='member' WHERE space_id=$1 AND user_id=$2", [w.space,w.owner]);
  const projects = new PgProjectRepository(db.pool);
  await projects.addMember(identityB, projectB, {user_id:w.owner,role:'viewer'});
  expect(await contexts.canAgentParticipate(visibleB,w.agent,userB)).toBe(false);
  await projects.addMember(identityB, projectB, {user_id:w.owner,role:'member'});
  // Restoring writer status does not resurrect old consent.
  expect(await contexts.canAgentParticipate(visibleB,w.agent,userB)).toBe(false);
  await roster.addExistingAgent(w.identity,roomB,{agent_id:w.agent,confirm_room_share:true,share_private_with_member_ids:[userB,newcomer,laterMember]});
  expect(await contexts.canAgentParticipate(visibleB,w.agent,userB)).toBe(true);
  const departureRun = await sendB("Must not execute after the grant issuer leaves.");
  await roster.removeUser(identityB, roomB, w.owner);
  expect(await w.execute(departureRun.run_ids[0]!)).toMatchObject({status:"failed"});
  expect(host!.promptsFor(departureRun.run_ids[0]!)).toEqual([]);
  expect(await contexts.canAgentParticipate(visibleB,w.agent,userB)).toBe(false);
  expect((await db.pool.query("SELECT id FROM room_agent_access_grants WHERE room_id=$1 AND agent_id=$2 AND revoked_at IS NULL",[roomB,w.agent])).rows).toEqual([]);
  await db.pool.query("UPDATE room_user_members SET status='active' WHERE room_id=$1 AND user_id=$2", [roomB,w.owner]);
  expect(await contexts.canAgentParticipate(visibleB,w.agent,userB)).toBe(false);
  await roster.addExistingAgent(w.identity,roomB,{agent_id:w.agent,confirm_room_share:true,share_private_with_member_ids:[userB,newcomer,laterMember]});
  const queued = await sendB("Must not execute after revocation.");
  // The production removal holds the Room lock and revokes its grants.
  await roster.removeAgent(w.identity,roomB,w.agent);
  const handlers = new JobHandlerRegistry(); registerAgentRunHandler(handlers,config, settleRunBehindJob);
  const worker = new JobWorker(new PgJobQueueRepository(db.pool, settleRunBehindJob),handlers,"revoked-room",["agent_run"],0);
  await worker.processOne();
  expect(host!.promptsFor(queued.run_ids[0]!)).toEqual([]);
  expect((await new PgRunRepository(db.pool).getRun(w.space,queued.run_ids[0]!))?.status).toBe("failed");
  const repository = new PgConversationExecutionContextRepository(db.pool);
  const session = await repository.getVisibleSession(identityB,conversationB.id);
  expect(await repository.canAgentParticipate(session!,w.agent,userB)).toBe(false);
  expect(await contentDecisionFromDb(db.pool,identityB,"agent",w.agent)).toBe("deny");
});
