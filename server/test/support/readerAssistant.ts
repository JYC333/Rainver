import { settleRunBehindJob } from "../../src/modules/runs/jobSettlement.js";
import { randomUUID } from "node:crypto";
import { ORDINARY_TOOLS_RUN_PROTOCOL } from "@rainver/protocol";
import type { Pool } from "pg";
import type { ServerConfig } from "../../src/config.js";
import { sharedHostConnectionRegistry } from "../../src/modules/hosts/connectionRegistry.js";
import { JobHandlerRegistry } from "../../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../../src/modules/jobs/repository.js";
import { JobWorker } from "../../src/modules/jobs/worker.js";
import { RuntimeContextPolicyRepository } from "../../src/modules/policy/runtimeContextPolicyRepository.js";
import { QUESTION_FORGET_JOB } from "../../src/modules/reader/questionContract.js";
import { registerReaderQuestionJob } from "../../src/modules/reader/questionRun.js";
import { updateSpaceRetrievalSettings } from "../../src/modules/retrieval/settings.js";
import { registerAgentRunHandler } from "../../src/modules/runs/agentRunHandler.js";
import { ensureDefaultRuntimeProfile, seedAgentWithVersion } from "./domainSeeds.js";
import { SyntheticAcpHost } from "./syntheticAcpHost.js";

export const ASSISTANT_MODELS = ["fast/one", "deep/two"];

/** A person's Assistant that can answer about a PDF: on a Host of its own behind which no model runs, in Spaces that let their content reach one. */
export async function seedReaderAssistant(pool: Pool, config: ServerConfig, { person, home, persona = "Assistant", spaces }: {
  person: string; home: string; persona?: string;
  /** Beside the Personal Space, with somebody who may set its policy. */
  spaces: { id: string; owner: string }[];
}) {
  const rows = (sql: string, params: unknown[]) => pool.query(sql, params), [assistant, hostId] = [randomUUID(), randomUUID()];
  for (const { id, owner } of [{ id: home, owner: person }, ...spaces]) {
    await updateSpaceRetrievalSettings(pool, id, { external_egress_enabled: true });
    await new RuntimeContextPolicyRepository(pool).write({ spaceId: id, userId: owner }, "space", id, { base_version_id: null, policy: { constraints: {}, preferences: {} }, reason: "Synthetic policy" });
  }
  await rows("INSERT INTO machines (id, owner_user_id, display_name, device_kind, created_at, updated_at) VALUES ($1, $2, 'Desk', 'desktop', now(), now())", [hostId, person]);
  const options = { prompt_capabilities: { image: true }, config_options: [{ type: "select", id: "model", name: "Model", category: "model", current_value: ASSISTANT_MODELS[0], options: ASSISTANT_MODELS.map((value) => ({ value, name: value.toUpperCase() })) }] };
  await rows(
    `INSERT INTO hosts (id, owner_user_id, machine_id, name, kind, environment_kind, status, capabilities_json, last_heartbeat_at, created_at, updated_at)
     VALUES ($1, $2, $1, 'Desk', 'remote', 'linux_native', 'online', $3::jsonb, now(), now(), now())`,
    [hostId, person, JSON.stringify({
      execution_workspaces: { version: 2 }, workspace_read_only: { supported: true, mechanism: "bwrap-v1", reason: null }, ordinary_tools_runs: { protocol: ORDINARY_TOOLS_RUN_PROTOCOL }, runtimes: [], versions: {},
      installations: { opencode: [{ id: "managed:1.0.0", version: "1.0.0", logged_in: true, health_check_protocol: "acp", options }] },
    })]);
  await seedAgentWithVersion(pool, { space: home, owner: person, agent: assistant, version: randomUUID(), name: "Assistant", systemPrompt: persona, seedDefaultRuntimeProfile: false });
  await rows("UPDATE agents SET agent_kind = 'system_assistant', project_id = NULL WHERE id = $1", [assistant]);
  const profile = await ensureDefaultRuntimeProfile(pool, { agent: assistant, space: home, runtimeKey: "opencode", executionHostId: hostId, runtimeInstallation: "managed:1.0.0", workspaceMode: "managed" });
  await rows("INSERT INTO sessions (id, space_id, user_id, title, status, metadata_json, created_at, updated_at) VALUES ($1, $2, $3, 'Assistant', 'active', $4::jsonb, now(), now())",
    [randomUUID(), home, person, JSON.stringify({ wechat_personal: true, personal_reply_model: { mode: "cli", runtime_profile_id: profile, model: ASSISTANT_MODELS[0], fallback: false } })]);
  const host = new SyntheticAcpHost(sharedHostConnectionRegistry, hostId, undefined, [{ type: "select", id: "model", name: "Model", category: "model", currentValue: ASSISTANT_MODELS[0], options: ASSISTANT_MODELS.map((value) => ({ value, name: value })) }]).connect();
  const handlers = new JobHandlerRegistry();
  registerAgentRunHandler(handlers, config, settleRunBehindJob);
  registerReaderQuestionJob(handlers, config);
  const worker = new JobWorker(new PgJobQueueRepository(pool, settleRunBehindJob), handlers, "reader-questions", ["agent_run", QUESTION_FORGET_JOB], 0);
  return { assistant, hostId, profile, host, worker };
}
