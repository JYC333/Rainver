import { settleRunBehindJob } from "../../src/modules/runs/jobSettlement.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { loadConfig } from "../../src/config.js";
import { __setAuthIdentityForTests } from "../../src/modules/auth/identity.js";
import { sharedHostConnectionRegistry } from "../../src/modules/hosts/connectionRegistry.js";
import { JobHandlerRegistry } from "../../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../../src/modules/jobs/repository.js";
import { JobWorker } from "../../src/modules/jobs/worker.js";
import { RuntimeContextPolicyRepository } from "../../src/modules/policy/runtimeContextPolicyRepository.js";
import { syncBuiltinPrompts } from "../../src/modules/prompts/builtins.js";
import { updateSpaceRetrievalSettings } from "../../src/modules/retrieval/settings.js";
import { RoomService } from "../../src/modules/rooms/service.js";
import { registerAgentRunHandler } from "../../src/modules/runs/agentRunHandler.js";
import { runsModule } from "../../src/modules/runs/routeModule.js";
import { ConversationExecutionContextService } from "../../src/modules/sessions/executionContextService.js";
import { PgSessionRepository } from "../../src/modules/sessions/repository.js";
import { ensureDefaultRuntimeProfile, seedAgentWithVersion, seedRoomManager, seedSpaceMember, seedSpaceOwnerProject } from "./domainSeeds.js";
import { buildModuleServer } from "./moduleServer.js";
import { resetTables } from "./resetTables.js";
import { SyntheticAcpHost } from "./syntheticAcpHost.js";
import type { TestDatabase } from "./testDatabase.js";

/** One fresh Room per test, with real dispatch up to the in-process ACP host. */
export function useContextTraceRoom(db: TestDatabase) {
  let home: string;
  let app: FastifyInstance | undefined;
  let host: SyntheticAcpHost | undefined;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "rainver-context-trace-"));
  });
  beforeEach(async () => {
    if (!db.available) return;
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

  return async function setupRoomWorld() {
    const space = randomUUID();
    const otherSpace = randomUUID();
    const owner = randomUUID();
    const member = randomUUID();
    const outsider = randomUUID();
    const project = randomUUID();
    const otherProject = randomUUID();
    const agent = randomUUID();
    const hostId = randomUUID();

    await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
    await seedSpaceOwnerProject(db.pool, { space: otherSpace, owner: outsider, project: otherProject, spaceType: "personal" });
    await seedSpaceMember(db.pool, { space, user: member, role: "member" });
    await db.pool.query(
      `INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'member', 'active', now(), now())`,
      [randomUUID(), space, project, member],
    );
    await db.pool.query(
      `INSERT INTO machines (id, owner_user_id, display_name, device_kind, created_at, updated_at)
       VALUES ($1, NULL, 'Trace host machine', 'server', now(), now())`,
      [hostId],
    );
    await db.pool.query(
      `INSERT INTO hosts (id, owner_user_id, machine_id, name, kind, environment_kind, status,
         capabilities_json, last_heartbeat_at, created_at, updated_at)
       VALUES ($1, NULL, $1, 'Trace server host', 'server', 'server', 'online', $2::jsonb, now(), now(), now())`,
      [hostId, JSON.stringify({
        execution_workspaces: { version: 2 },
        runtimes: [],
        versions: {},
        installations: {
          opencode: [{
            id: "managed:1.0.0",
            version: "1.0.0",
            logged_in: true,
            health_check_protocol: "acp",
            options: { config_options: [], prompt_capabilities: { image: true, embedded_context: false, resource_link: true } },
          }],
        },
      })],
    );
    await seedAgentWithVersion(db.pool, {
      space,
      owner,
      agent,
      version: randomUUID(),
      systemPrompt: "Follow the project instruction carefully.",
      seedDefaultRuntimeProfile: false,
    });
    const profile = await ensureDefaultRuntimeProfile(db.pool, {
      agent,
      space,
      runtimeKey: "opencode",
      executionHostId: hostId,
      runtimeInstallation: "managed:1.0.0",
      workspaceMode: "managed",
    });
    await new RuntimeContextPolicyRepository(db.pool).write({ spaceId: space, userId: owner }, "space", space, {
      base_version_id: null,
      policy: { constraints: {}, preferences: {} },
      reason: "Context trace test policy",
    });
    await updateSpaceRetrievalSettings(db.pool, space, { external_egress_enabled: true });

    // Publish a Project Instruction and Project Brief so Project standing context participates.
    const instructionId = randomUUID();
    const briefId = randomUUID();
    await db.pool.query(
      `INSERT INTO project_instruction_versions (id, space_id, project_id, version, title, instruction_text, status, published_at, created_by_user_id, created_at)
       VALUES ($1, $2, $3, 'v1', 'Handover Policy', 'Always verify handover notes before answering.', 'published', now(), $4, now())`,
      [instructionId, space, project, owner],
    );
    await db.pool.query(
      `INSERT INTO project_brief_versions (id, space_id, project_id, version, goal, project_status, source_refs_json, status, published_at, created_by_user_id, created_at)
       VALUES ($1, $2, $3, 'v1', 'Keep handover rationale traceable across runs.', 'active', '[]'::jsonb, 'published', now(), $4, now())`,
      [briefId, space, project, owner],
    );
    await db.pool.query(
      `UPDATE projects SET active_instruction_version_id=$2, active_brief_version_id=$3 WHERE id=$1 AND space_id=$4`,
      [project, instructionId, briefId, space],
    );

    // Set up Room with owner + member and agent as manager.
    await syncBuiltinPrompts(db.pool, resolve(process.cwd(), "..", "catalog"));
    const room = (await db.pool.query<{ id: string }>(
      `SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2 AND is_mainline=true`,
      [space, project],
    )).rows[0]!.id;
    await seedRoomManager(db.pool, { space, room, agent });
    await db.pool.query(
      `INSERT INTO room_user_members (id, space_id, room_id, user_id, role, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'member', 'active', now(), now())
       ON CONFLICT DO NOTHING`,
      [randomUUID(), space, room, member],
    );
    const session = await new PgSessionRepository(db.pool).createRoomConversation({
      space_id: space,
      room_id: room,
      project_id: project,
      project_folder_id: null,
      title: "Handover Thread",
      metadata: {},
    });
    await new ConversationExecutionContextService(db.pool).initialize({ spaceId: space, userId: owner }, session.id, {
      selection: { execution_host_id: hostId, primary: { kind: "managed" } },
      runtime: { agent_id: agent, runtime_profile_id: profile, runtime_key: "opencode", runtime_installation: "managed:1.0.0" },
    });

    const config = loadConfig({
      SERVER_DATABASE_URL: db.connectionUri,
      SERVER_INTERNAL_TOKEN: "internal-token",
      RAINVER_HOME: home,
    });
    host = new SyntheticAcpHost(sharedHostConnectionRegistry, hostId).connect();
    app = buildModuleServer(config, [runsModule]);

    const handlers = new JobHandlerRegistry();
    registerAgentRunHandler(handlers, config, settleRunBehindJob);
    const worker = new JobWorker(new PgJobQueueRepository(db.pool, settleRunBehindJob), handlers, "context-trace-worker", ["agent_run"], 0);
    const rooms = new RoomService(config, db.pool);

    const execute = async (runId: string) => {
      for (let i = 0; i < 6; i += 1) {
        const state = (await db.pool.query<{ status: string }>("SELECT status FROM runs WHERE id=$1", [runId])).rows[0]!;
        if (["succeeded", "failed", "cancelled", "degraded"].includes(state.status)) break;
        const worked = await worker.processOne();
        if (!worked) break;
      }
      return (await db.pool.query<{ status: string; error_message: string | null }>(
        "SELECT status, error_message FROM runs WHERE id=$1",
        [runId],
      )).rows[0]!;
    };

    const getTrace = async (runId: string, viewer: { spaceId: string; userId: string }) => {
      __setAuthIdentityForTests(viewer);
      return app!.inject({ method: "GET", url: `/api/v1/runs/${runId}/trace` });
    };

    return {
      space,
      host,
      otherProject,
      otherSpace,
      owner,
      member,
      outsider,
      project,
      agent,
      room,
      sessionId: session.id,
      instructionId,
      briefId,
      rooms,
      execute,
      getTrace,
    };
  };
}
