import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { PgHostThreadRepository } from "../src/modules/hosts/threadRepository.js";
import { canApplyConversationModel } from "../src/modules/runs/retainedModelSwitch.js";
import { normalizeUsageObservation } from "../src/modules/usage/normalizer.js";
import { PgUsageRepository } from "../src/modules/usage/repository.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedRun, seedServerHost, seedSpaceOwnerProject } from "./support/domainSeeds.js";

const SPACE = randomUUID(), OWNER = randomUUID(), PROJECT = randomUUID(), CONVERSATION = randomUUID();
const AGENT = randomUUID(), VERSION = randomUUID(), HOST = randomUUID();
const db = useTestDatabase(import.meta.filename);

let sequence = 0;
/** A Run on the thread; `reported` is what the runtime said when the prompt was sent, absent when none was. */
async function threadRun(threadId: string, input: {
  reported?: string; session?: string | null; fallback?: boolean; launched?: boolean;
} = {}): Promise<string> {
  const id = randomUUID();
  sequence += 1;
  const at = new Date(Date.UTC(2026, 9, 1, 0, sequence)).toISOString();
  await seedRun(db.pool, { id, space: SPACE, owner: OWNER, agent: AGENT, version: VERSION, existingAgent: sequence > 1, now: at });
  await db.pool.query("UPDATE runs SET host_task_thread_id = $2, model_override_json = $3::jsonb WHERE id = $1", [id, threadId, JSON.stringify({
    host_thread: { runtime_session_id: input.session === undefined ? "session-1" : input.session },
    ...(input.reported ? { runtime_reported_model: input.reported } : {}),
    ...(input.fallback ? { runtime_model_fallback: { title: "Fell back" } } : {}),
  })]);
  if (input.launched !== false) {
    await db.pool.query(`INSERT INTO run_attempts (id, space_id, run_id, attempt_number, status, launch_id, created_at, updated_at)
      VALUES ($1, $2, $3, 1, 'failed', $1, $4, $4)`, [randomUUID(), SPACE, id, at]);
  }
  return id;
}

describe("the model of a resumed session, for a Run nobody is watching", () => {
  let thread = "";
  const allowed = (model: string | null, run: { host_task_thread_id?: string } = {}) => canApplyConversationModel(db.pool, {
    space_id: SPACE, trigger_origin: "automation", delegation_id: null, model_override_json: null, host_task_thread_id: thread, ...run,
  }, "session-1", model);

  beforeEach(async () => {
    if (!db.available) return;
    sequence = 0;
    await resetTables(db.pool, ["host_threads", "sessions", "agents", "hosts", "machines", "projects", "spaces", "users"], { cascade: true });
    const { now } = await seedSpaceOwnerProject(db.pool, { space: SPACE, owner: OWNER, project: PROJECT });
    await seedServerHost(db.pool, { id: HOST, installations: {} });
    await db.pool.query(`INSERT INTO sessions (id, space_id, project_id, room_id, status, created_at, updated_at)
      SELECT $1, space_id, $3, id, 'active', $4, $4 FROM rooms WHERE space_id = $2 AND is_mainline LIMIT 1`, [CONVERSATION, SPACE, PROJECT, now]);
    const seed = randomUUID();
    await seedRun(db.pool, { id: seed, space: SPACE, owner: OWNER, agent: AGENT, version: VERSION, now });
    sequence = 1;
    thread = (await new PgHostThreadRepository(db.pool).getOrCreateForConversationAgent({
      executionHostId: HOST, workspaceMode: "managed", spaceId: SPACE, sessionId: CONVERSATION, agentId: AGENT,
      runtimeKey: "codex_cli", createdByUserId: OWNER,
    })).id;
    await db.pool.query(`UPDATE host_threads SET vendor_session_id = 'session-1', context_tokens = 90000,
      context_window_tokens = 200000 WHERE id = $1`, [thread]);
  });

  it("sets a full session back to the model it last ran on, and to no other", async (ctx) => {
    if (!db.available) return ctx.skip();
    await threadRun(thread, { reported: "gpt-6.2-sol" });
    expect(await allowed("gpt-6.2-sol")).toBe(true);
    expect(await allowed("gpt-6.1-terra")).toBe(false);
    expect(await allowed(null)).toBe(false);
    // Follow-ups that failed before their prompt say nothing about the session.
    await threadRun(thread);
    await threadRun(thread, { launched: false });
    expect(await allowed("gpt-6.2-sol")).toBe(true);
    // The person has since moved the session to another model.
    await threadRun(thread, { reported: "gpt-6.1-terra" });
    expect(await allowed("gpt-6.2-sol")).toBe(false);
    expect(await allowed("gpt-6.1-terra")).toBe(true);
  });

  it("trusts only what this session reported without falling back", async (ctx) => {
    if (!db.available) return ctx.skip();
    const opened = await threadRun(thread, { reported: "gpt-6.2-sol", session: null });
    expect(await allowed("gpt-6.2-sol")).toBe(false);
    // The Run that opened the session named none at its start; its usage record does.
    const usage = new PgUsageRepository(db.pool);
    await usage.appendEvent(normalizeUsageObservation({
      space_id: SPACE, event_type: "llm.generation", source_type: "local_run", execution_channel: "local_cli",
      run_id: opened, agent_id: AGENT, runtime_key: "codex_cli", external_session_id: "session-1",
      usage_details: { input: 1, output: 2 }, usage_accuracy: "provider_reported", idempotency_key: randomUUID(),
    }, await usage.getOrCreateInstanceId(), { owner_user_id: OWNER, visibility: "selected_users", access_level: "full",
      source_resource_type: null, source_resource_id: null, project_folder_id: null, project_id: null, grant_snapshots: [] }));
    expect(await allowed("gpt-6.2-sol")).toBe(true);
    await threadRun(thread, { reported: "gpt-6.2-sol", fallback: true });
    expect(await allowed("gpt-6.2-sol")).toBe(false);
    await threadRun(thread, { reported: "gpt-6.2-sol", session: "session-0" });
    expect(await allowed("gpt-6.2-sol")).toBe(false);
  });

  it("leaves a runtime with model aliases to its own check", async (ctx) => {
    if (!db.available) return ctx.skip();
    await db.pool.query("UPDATE host_threads SET runtime_key = 'claude_code' WHERE id = $1", [thread]);
    await threadRun(thread, { reported: "opus" });
    expect(await allowed("opus")).toBe(false);
  });
});
