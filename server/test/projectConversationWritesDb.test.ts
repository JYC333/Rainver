import {CliAgentToolTransport} from '../src/modules/runs/cliToolTransport.js';
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { SystemActionId } from "@rainver/protocol";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedAgentWithVersion, seedSpaceMember } from "./support/domainSeeds.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { PgProjectRepository } from "../src/modules/projects/repository.js";
import { PgTaskRepository } from "../src/modules/tasks/repository.js";
import { ProjectDefinitionProposalService } from "../src/modules/projects/projectDefinitionProposalService.js";
import { PgProposalApplyService } from "../src/modules/proposals/applyService.js";
import { registerProjectWorkSystemActionExecutors } from "../src/modules/projectWork/projectWorkSystemActionExecutors.js";
import { TASK_FAN_OUT_PER_TURN } from "../src/modules/tasks/turnFanOut.js";
import type { SystemActionExecutor } from "../src/modules/systemActions/gateway.js";
import type { RunRecord } from "../src/modules/runs/repository.js";

// What a person's Room turn writes when they state a goal or ask for a plan,
// exercised the way the conversation reaches it — not the way the web form does.

const SPACE = "66666666-6666-4666-8666-666666666666";
const AGENT = "6bbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const AGENT_VERSION = "6ccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OWNER = "6eeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
/** A Space member (not owner/admin) who owns a Project of their own. */
const MEMBER = "6ffffff0-ffff-4fff-8fff-ffffffffffff";

type ExecutorResult = { modelResult: Record<string, unknown>; summary: Record<string, unknown> };

const db = useTestDatabase(import.meta.filename);

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["proposals", "project_brief_versions", "tasks", "project_work_events", "actors", "jobs", "runs", "agent_versions", "agents", "space_objects", "projects", "space_memberships", "users", "spaces"],
    { cascade: true },
  );
  const now = new Date().toISOString();
  await db.pool.query(`INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1, 'Household', 'household', $2, $2)`, [SPACE, now]);
  await db.pool.query(`INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source) VALUES ($1, 'Owner', 'active', $2, $2, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [OWNER, now]);
  await db.pool.query(
    `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, 'owner', 'active', $4, $4)`,
    [randomUUID(), SPACE, OWNER, now],
  );
  await seedSpaceMember(db.pool, { space: SPACE, user: MEMBER, role: "member", now });
  await seedAgentWithVersion(db.pool, { agent: AGENT, version: AGENT_VERSION, space: SPACE, owner: OWNER, now });
});

const identity = (userId = OWNER) => ({ spaceId: SPACE, userId });

/** A Run row for a proposal to hang off; the FK is real. */
async function seedConversationRun(): Promise<string> {
  const id = randomUUID();
  await db.pool.query(
    `INSERT INTO runs (id, space_id, agent_id, agent_version_id, run_type, trigger_origin, status, mode, owner_user_id, visibility, created_at, updated_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json)
     VALUES ($1, $2, $3, $4, 'agent', 'manual', 'succeeded', 'live', $5, 'space_shared', now(), now(), 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
    [id, SPACE, AGENT, AGENT_VERSION, OWNER],
  );
  return id;
}

async function configFor() {
  return loadConfig({ SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: await mkdtemp(join(tmpdir(), "rainver-conversation-writes-")) });
}

describe("stating the Project's goal in conversation", () => {
  it("supersedes a pending draft when the goal is revised before anyone decided", async () => {
    if (!db.available) return;
    // "Set my goal to X" … "actually, make it Y". The second call returns the
    // draft for Y. Do not hand back the draft for X.
    const project = await new PgProjectRepository(db.pool).create(identity(), { name: "Memory layer" });
    const service = new ProjectDefinitionProposalService(db.pool);
    const firstRun = await seedConversationRun();
    const first = await service.proposeDefinition(identity(), project.id as string, { goal: "Ship a memory layer" }, { agentId: AGENT, runId: firstRun, idempotencyKey: "call-1" });
    const same = await service.proposeDefinition(identity(), project.id as string, { goal: "Ship a memory layer" }, { agentId: AGENT, runId: firstRun, idempotencyKey: "call-2" });
    expect(same.proposal.id).toBe(first.proposal.id);

    // A later turn (another run) with different wording; the same run
    // re-proposing is a retry and keeps its draft (`inquiryDirectWritesDb`).
    const revised = await service.proposeDefinition(identity(), project.id as string, { goal: "Ship a reliable memory layer by Q2" }, { agentId: AGENT, runId: await seedConversationRun(), idempotencyKey: "later-turn" });
    expect(revised.proposal.id).not.toBe(first.proposal.id);
    const statuses = await db.pool.query<{ id: string; status: string }>(
      `SELECT id, status FROM proposals WHERE id = ANY ($1::varchar[]) ORDER BY created_at`,
      [[first.proposal.id, revised.proposal.id]],
    );
    expect(statuses.rows.map((row) => row.status)).toEqual(["superseded", "pending"]);
  });

  it("lets the Project's owner accept it even when they are only a Space member", async () => {
    if (!db.available) return;
    // The proposal asks for an "owner" approver; that is the Project's owner,
    // which is what the applier itself checks. Do not compare the Space role
    // alone: this person would see Accept and then be refused.
    const project = await new PgProjectRepository(db.pool).create(identity(MEMBER), { name: "My own project" });
    const proposed = await new ProjectDefinitionProposalService(db.pool)
      .proposeDefinition(identity(MEMBER), project.id as string, { goal: "Finish the thesis" }, { agentId: AGENT });
    const accepted = await PgProposalApplyService.fromConfig(await configFor()).accept(proposed.proposal.id as string, identity(MEMBER));
    expect(accepted).not.toBeNull();
    const brief = await db.pool.query(`SELECT 1 FROM project_brief_versions WHERE project_id = $1 AND goal = 'Finish the thesis'`, [project.id]);
    expect(brief.rowCount).toBe(1);
  });
});

/** The Agent's task.create through its real Run tool transport and the core. */
async function agentCreate(run: RunRecord, input: object, key: string): Promise<any> {
  await db.pool.query("UPDATE runs SET project_id=$2,instructed_by_user_id=$3,status='running',permission_snapshot_json=$4::jsonb WHERE id=$1",
    [run.id, run.project_id, run.instructed_by_user_id, JSON.stringify({ tool_grants: [{ action_id: "task.create" }] })]);
  const stored = (await db.pool.query("SELECT * FROM runs WHERE id=$1", [run.id])).rows[0];
  const result: any = await new CliAgentToolTransport(await configFor()).call(stored, { id: key, name: "task.create", arguments: input });
  if (result.httpStatus >= 400) throw Object.assign(new Error(result.body.error.message), { statusCode: result.httpStatus });
  return result;
}

describe("asking for a plan in conversation", () => {
  it("records the timing the person gave, and reads it back for a recommendation", async () => {
    if (!db.available) return;
    const project = await new PgProjectRepository(db.pool).create(identity(), { name: "Memory layer" });
    const config = await configFor();
    const run = {
      id: await seedConversationRun(), space_id: SPACE, agent_id: AGENT, project_id: project.id, run_group_id: null,
      instructed_by_user_id: OWNER, trigger_origin: "manual", session_id: randomUUID(),
    } as unknown as RunRecord;
    const executors = new Map<SystemActionId, SystemActionExecutor>();
    registerProjectWorkSystemActionExecutors(executors, config, run);

    const created = await agentCreate(run, { title: "Draft the schema", priority: "high", due_at: "2026-09-12", start_after: "2026-09-08" }, "call-1");
    expect(created.summary).toMatchObject({ tool_name: "task.create", ok: true });

    const listed = await executors.get("task.list" as SystemActionId)!({}, { idempotency_key: "call-2" } as never) as ExecutorResult;
    const tasks = (listed.modelResult as { tasks: Array<Record<string, unknown>> }).tasks;
    expect(tasks).toHaveLength(1);
    // Do not return ids alone. "What should I do next?" would be answerable
    // only by restating titles. The state a recommendation is grounded in
    // comes back.
    expect(tasks[0]).toMatchObject({
      title: "Draft the schema",
      priority: "high",
      due_at: expect.stringContaining("2026-09-12"),
      start_after: expect.stringContaining("2026-09-08"),
      blocked_reason: null,
    });
  });

  it("stops creating Tasks at the per-turn bound, and gives the next turn a fresh one", async () => {
    if (!db.available) return;
    // ADR 0017 §2: a decomposition creates at most five Threads or Tasks per
    // turn, as an execution ceiling rather than prompt text.
    const project = await new PgProjectRepository(db.pool).create(identity(), { name: "Fan-out" });
    const config = await configFor();
    const executorsFor = async () => {
      const run = {
        id: await seedConversationRun(), space_id: SPACE, agent_id: AGENT, project_id: project.id, run_group_id: null,
        instructed_by_user_id: OWNER, trigger_origin: "manual", session_id: randomUUID(),
      } as unknown as RunRecord;
      void config;
      return (index: number) => agentCreate(run, { title: `Step ${index}` }, `call-${run.id}-${index}`);
    };

    const create = await executorsFor();
    for (let index = 0; index < TASK_FAN_OUT_PER_TURN; index += 1) await create(index);
    await expect(create(TASK_FAN_OUT_PER_TURN)).rejects.toMatchObject({ statusCode: 429, message: expect.stringContaining("next turn") });
    const tasks = await db.pool.query(`SELECT id FROM tasks WHERE project_id = $1`, [project.id]);
    expect(tasks.rows).toHaveLength(TASK_FAN_OUT_PER_TURN);

    const nextTurn = await executorsFor();
    await expect(nextTurn(0)).resolves.toMatchObject({ summary: { ok: true } });
  });

  it("keeps a Task-addressed action inside the Run's own Project, even for a Task the person can read", async () => {
    if (!db.available) return;
    // A Room is one Project's conversation; an id from a sibling Project the
    // same person owns is still not this conversation's to move. It answers
    // as not found, with the ids this Project actually has.
    const projects = new PgProjectRepository(db.pool);
    const mine = await projects.create(identity(), { name: "Mine" });
    const sibling = await projects.create(identity(), { name: "Sibling" });
    const config = await configFor();
    const run = {
      id: await seedConversationRun(), space_id: SPACE, agent_id: AGENT, project_id: mine.id, run_group_id: null,
      instructed_by_user_id: OWNER, trigger_origin: "manual", session_id: randomUUID(),
    } as unknown as RunRecord;
    const executors = new Map<SystemActionId, SystemActionExecutor>();
    registerProjectWorkSystemActionExecutors(executors, config, run);
    const created = await agentCreate(run, { title: "Mine to move" }, "call-1");
    const siblingTask = await new PgTaskRepository(db.pool).createTask(identity(), { project_id: sibling.id, title: "Not yours to move" });

    await db.pool.query("UPDATE runs SET project_id=$2,instructed_by_user_id=$3,status='running',permission_snapshot_json=$4::jsonb WHERE id=$1",
      [run.id,mine.id,OWNER,JSON.stringify({tool_grants:[{action_id:'task.report'}]})]);
    const stored=(await db.pool.query('SELECT * FROM runs WHERE id=$1',[run.id])).rows[0];
    const transport=new CliAgentToolTransport(config);
    const denied:any=await transport.call(stored,{id:'call-2',name:'task.report',arguments:{task_id:siblingTask.id,summary:'reaching across'}});
    expect(denied.httpStatus).toBe(404);expect(JSON.stringify(denied.body)).not.toContain('Not yours to move');
    const allowed:any=await transport.call(stored,{id:'call-3',name:'task.report',arguments:{task_id:created.body.data.task_id,summary:'own Task'}});
    expect(allowed.httpStatus).toBe(200);expect(allowed.body.data.task_id).toBe(created.body.data.task_id);
  });
});
