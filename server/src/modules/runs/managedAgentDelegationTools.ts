import { excerpt, resultBudget } from "../agentGroups/handoffBudget.js";
import { hasScopedPrompt, scopedRunHasNotes, scopedToolRelease, SCOPED_NOTE_WITHHELD } from "../agents/scopedNoteContext.js";
import { withQueryableTransaction } from "../routeUtils/common.js";
import type {
  CanonicalToolCall,
  CanonicalToolDefinition,
} from "@rainver/protocol";
import * as protocol from "@rainver/protocol";
import { mayStartOwnClone } from "./ownCloneAdmission.js";
import { RoomRunControl } from "./roomRunControl.js";
import type { ServerConfig } from "../../config.js";
import { getDbPool, type Pool } from "../../db/pool.js";
import {
  AgentGroupRunService,
  type AgentGroupIdentity,
  type SpawnChildRunInput,
} from "../agentGroups/service.js";
import { PgAgentGroupRepository } from "../agentGroups/repository.js";
import { PgRunRepository, type AgentRunRecord } from "./repository.js";
import { runAssignedTaskExcerpt } from "./runAssignedTask.js";
import { DELEGATION_INLINE_INSTRUCTION_CHARS } from "../agentGroups/delegationBrief.js";
import { isHardTerminalRunStatus } from "./orchestrationResults.js";
import { CollaborationBudgetSchema } from "../agentGroups/collaborationBudgetRepository.js";
import type { SystemActionDispatchResult } from "../systemActions/toolResult.js";

const AGENT_DELEGATE_TOOL = "agent.delegate";
const AGENT_WAIT_FOR_RESULTS_TOOL = "agent.wait_for_results";

export interface AgentDelegationTarget {
  agent_id: string;
  name: string;
  role: string;
  /** The calling Agent itself: delegating here starts an independent clone of it. */
  own_clone?: true;
  capabilities_json?: Record<string, unknown> | null;
}

interface AgentDelegationToolBinding {
  targets: AgentDelegationTarget[];
  toolDefinitions: CanonicalToolDefinition[];
  service: Pick<AgentGroupRunService, "spawnChildRun"> & Partial<Pick<AgentGroupRunService, "preflightSpawnChildRunPolicy" | "spawnChildRunAuthorized">>;
  pool: Pool | null;
  config: ServerConfig;
  control?: RoomRunControl;
}

export interface AgentDelegationToolDeps {
  pool?: Pool;
  service?: Pick<AgentGroupRunService, "spawnChildRun"> & Partial<Pick<AgentGroupRunService, "preflightSpawnChildRunPolicy" | "spawnChildRunAuthorized">>;
  targets?: AgentDelegationTarget[] | null;
}

export async function resolveAgentDelegationToolBinding(
  config: ServerConfig,
  run: AgentRunRecord,
  deps: AgentDelegationToolDeps = {},
): Promise<AgentDelegationToolBinding | null> {
  if (!run.run_group_id || !run.root_run_id || !run.instructed_by_user_id) return null;
  let sharedPool = deps.pool;
  const pool = (): Pool => {
    sharedPool ??= getDbPool(requiredDatabaseUrl(config));
    return sharedPool;
  };
  const targets = deps.targets ?? await loadDelegationTargets(config, run, pool());
  const service = deps.service ?? new AgentGroupRunService(config, pool());
  return {
    targets,
    service,
    config,
    control: new RoomRunControl(config, () => pool()),
    pool: sharedPool ?? null,
    toolDefinitions: [
      ...(targets.length > 0 ? [agentDelegateToolDefinition(targets)] : []),
      agentWaitForResultsToolDefinition(targets.filter((target) => !target.own_clone), protocol),
      ...([
        ["agent.list_runs", "List active runs in this Room task instructed by the same person, including prior turns, workspace access and scheduling waits. Read this to check parallel execution or before cancelling; returns identifiers and status, never prompts or results.", protocol.AgentListRunsInputSchema],
        ["agent.message_run", "Pass a new or changed requirement to one run you delegated while it is working, without stopping it. Use this when the person adds something for work already handed out. Write the requirement completely; the target does not see your conversation. Returns whether the running Agent received it. A run that has not started, is waiting or has ended cannot take it: cancel and delegate again, or continue it with a new delegation. Copy run_id from your delegation receipt or agent.list_runs.", protocol.AgentMessageRunInputSchema],
        ["agent.cancel_run", "Cancel exactly one listed Room run when the person asks to stop or replace its work. Can stop quota-held, queued, waiting or executing work from prior turns. Copy run_id from agent.list_runs. Does not cancel children automatically; list and cancel abandoned waiting coordinators and their children explicitly. A cancelling result is not confirmation that execution stopped.", protocol.AgentCancelRunInputSchema],
      ] as const).map(([name, description, schema]) => ({ name, description, input_schema: protocol.systemActionInputJsonSchema({ input_schema: schema }) })),
    ],
  };
}

function agentDelegateToolDefinition(targets: readonly AgentDelegationTarget[]): CanonicalToolDefinition {
  // Budget/context use the trace-safe recursive validator at execution, but
  // their model-facing schemas below are deliberately plain objects.
  const schema = protocol.systemActionInputJsonSchema({
    input_schema: protocol.RuntimeDelegationOutputItemSchema.omit({ budget: true, context: true }),
  });
  return {
      name: AGENT_DELEGATE_TOOL,
      description: [
        "Delegate work to another active member of this agent room, or to a clone of yourself when you are listed as a target.",
        "Use this when work is outside your role, would benefit from another specialist, should be split into parallel sub-tasks, or when the user asks you to ask, call, consult, assign, or get independent work from another agent.",
        "Do not simulate the target agent's result; the server will create an auditable child run.",
        ...(targets.some((target) => target.own_clone) ? ["To hand off part of the work without another Agent, or to have it done with another model of your own CLI, target yourself: an independent clone starts with only the instruction you write, its own session and its own workspace. It uses the model the person set for your clones in this conversation unless you name one. Start one clone, for the work the person asked for now, and wait for it before the next. When a split into several at once would help, propose it to the person first; start them only when they asked for several or agreed, and pass their exact words as several_clones_quote."] : []),
        `Available targets: ${targets.map(targetLabel).join("; ")}`,
      ].join(" "),
      input_schema: {
        ...schema,
        properties: {
          ...schema.properties as Record<string, unknown>,
          target_agent_id: {
            type: "string",
            enum: targets.map((target) => target.agent_id),
            description: "The agent id to call: another room member, or your own id for a clone of yourself when it is listed.",
          },
          instruction: {
            type: "string",
            minLength: 1,
            description: [
              "The concrete task for the target agent.",
              "Name only the files and sections this task needs, and state what you already learned from them. Do not list whole guides or directories to read first: all the target reads stays in its context and is paid for again at every later step. The project's own rules reach it without you.",
              "Refer to material the target can already read — files in the shared workspace, earlier results by run id — by path or reference instead of copying it in.",
              "For a follow-up review, give the previous review Run, the previous and current commit, the remaining findings, and changed files or document sections. Ask each reviewer to check that delta and follow any affected dependency; request a fresh full review when the scope changes or an independent reassessment is needed.",
              "Do not write hand-over files into the workspace or /tmp for this: a read-only target cannot see /tmp, and the workspace is the person's own.",
              `Text that exists only in your own work may be written here; past ${DELEGATION_INLINE_INSTRUCTION_CHARS.toLocaleString("en-US")} characters Rainver stores the whole task and hands the target its beginning and a link to read the rest.`,
            ].join(" "),
          },
          review: {
            ...(schema.properties as Record<string, Record<string, unknown>>).review,
            description: "For a read-only code review, pass {} for an independent review or previous_run_id for this reviewer's completed Run, or its Run interrupted by a usage limit or server restart, in the same task, also from an earlier turn. A follow-up may resume its session after server verification.",
          },
          continuation: {
            ...(schema.properties as Record<string, Record<string, unknown>>).continuation,
            description: "For the same write task, pass previous_run_id, also when a usage limit or server restart interrupted that Run. A Run you delegated in an earlier turn also works while its workspace batch is open. The server resumes its session when it can, and otherwise passes on the saved progress.",
          },
          reason: {
            type: "string",
            minLength: 1,
            description: "Short reason for this delegation.",
          },
          budget: {
            type: "object",
            additionalProperties: true,
            description: "Optional trace-safe hints. Only when the person explicitly requests sustained task collaboration, declare collaboration on that Task's first collaboration delegation: task_id from task.list covering the entire authorized workflow (not just its current stage) and one or more fixed participant_agent_ids selected from the other active Room members. Nothing else is accepted: there is no mode, cap or limit to choose. Work a person's Room turn authorized — declared or temporary — has no total handoff or turn limit; the server counts it and posts Room reminders at 25, 50, 100, 200 and then every doubling, which never stop work. The original or coordinator completion turn may declare after temporary delegations; accounting starts at declaration. An Agent cannot change an active collaboration. Once its Task is done/cancelled, declare a new open Task and fixed participants in the same container, including on a completion turn. Pause, stop, lost authority, a closed or held Task, three children in a row without a result, depth one, per-turn fan-out and spend/subscription gates still stop or bound it",
            properties: {
              collaboration: protocol.systemActionInputJsonSchema({ input_schema: CollaborationBudgetSchema }),
            },
          },
          context: {
            type: "object",
            additionalProperties: true,
            description: "Optional trace-safe context policy hints.",
          },
        },
      },
    };
}

function agentWaitForResultsToolDefinition(
  targets: readonly AgentDelegationTarget[],
  protocol: typeof import("@rainver/protocol"),
): CanonicalToolDefinition {
  const generatedInputSchema = protocol.systemActionInputJsonSchema({ input_schema: protocol.AgentWaitForResultsInputSchema });
  const generatedProperties = (generatedInputSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
  return {
    name: AGENT_WAIT_FOR_RESULTS_TOOL,
    description: [
      "Pause this room agent run until other room agent runs finish, or read their completed results if they are already done.",
      "Use scope=current_turn when the same user message addressed multiple agents and your instruction depends on the other addressed agents' outputs.",
      "Use scope=own_delegations after delegating. It returns new results once. To reread one use scope=run_ids with its exact id.",
      "Use scope=run_ids only when you already have explicit run ids from prior tool results or audit context.",
      "If any dependency is still queued or running, the server pauses this run and resumes the same run after every dependency is terminal.",
      `Available room members and capabilities: ${targets.length ? targets.map(targetLabel).join("; ") : "no other active room members"}`,
    ].join(" "),
    input_schema: {
      ...generatedInputSchema,
      properties: {
        ...generatedProperties,
        scope: { ...generatedProperties.scope, description: "Which room runs to wait for. Defaults to own_delegations." },
        run_ids: { ...generatedProperties.run_ids, description: "Explicit run ids to wait for when scope is run_ids." },
        target_agent_ids: { ...generatedProperties.target_agent_ids, description: "Optional room agent ids used to filter current_turn dependencies." },
        reason: { ...generatedProperties.reason, description: "Short trace-safe reason for waiting." },
        resume_instruction: { ...generatedProperties.resume_instruction, description: "Instruction to follow when the dependency results are available." },
      },
    },
  };
}

async function loadDelegationTargets(
  config: ServerConfig,
  run: AgentRunRecord,
  pool?: Pool,
): Promise<AgentDelegationTarget[]> {
  const db = pool ?? getDbPool(requiredDatabaseUrl(config));
  const group=await new PgAgentGroupRepository(db).getGroup(run.space_id,run.run_group_id!);
  if(group?.room_id){
    const ids=await db.query<{agent_id:string}>(`SELECT agent_id FROM room_agent_members WHERE space_id=$1 AND room_id=$2 AND status='active' AND (agent_id<>$3 OR $4) ORDER BY agent_id=$3`,[run.space_id,group.room_id,run.agent_id,mayStartOwnClone(run)]);
    const targets:AgentDelegationTarget[]=[];
    for(const row of ids.rows){
      const member=await new PgAgentGroupRepository(db).getMemberWithAgentStatus({space_id:run.space_id,group_id:group.id,agent_id:row.agent_id,user_id:group.manager_user_id});
      if(!member||member.agent_status!=='active')continue;
      const agent=(await db.query<{name:string}>('SELECT name FROM agents WHERE space_id=$1 AND id=$2',[run.space_id,row.agent_id])).rows[0];
      targets.push({agent_id:row.agent_id,name:agent?.name||row.agent_id,role:member.role,...(row.agent_id===run.agent_id?{own_clone:true as const}:{}),capabilities_json:member.capabilities_json});
    }
    return targets;
  }
  const result = await db.query<AgentDelegationTarget>(
    `SELECT m.agent_id,
            COALESCE(NULLIF(a.name, ''), m.agent_id) AS name,
            m.role,
            m.capabilities_json
       FROM agent_run_groups g
       JOIN agent_run_group_members m
         ON m.space_id = g.space_id
        AND m.group_id = g.id
       JOIN agents a
         ON a.space_id = m.space_id
        AND a.id = m.agent_id
      WHERE g.space_id = $1
        AND g.id = $2
        AND g.status = 'active'
        AND m.status = 'active'
        AND a.status = 'active'
        AND m.agent_id <> $3
      ORDER BY m.created_at ASC, m.id ASC`,
    [run.space_id, run.run_group_id, run.agent_id],
  );
  return result.rows;
}

export async function runAgentRoomToolCall(
  call: CanonicalToolCall,
  binding: AgentDelegationToolBinding,
  run: AgentRunRecord,
  authorizedPolicy?: Awaited<ReturnType<AgentGroupRunService["preflightSpawnChildRunPolicy"]>>,
): Promise<SystemActionDispatchResult> {
  if (call.name === "agent.list_runs" || call.name === "agent.message_run" || call.name === "agent.cancel_run") {
    if (!binding.control) throw new Error("Room run controls unavailable");
    return binding.control.dispatch(call, run);
  }
  if (call.name === AGENT_WAIT_FOR_RESULTS_TOOL) {
    return runAgentWaitForResultsToolCall(call, binding, run);
  }
  if (call.name !== AGENT_DELEGATE_TOOL) {
    return {
      modelResult: { ok: false, tool: call.name, error: "Unknown agent room tool." },
      summary: { tool_name: call.name, ok: false, error_code: "unknown_agent_room_tool" },
    };
  }
  try {
    const { params, identity, input } = agentDelegatePolicyInput(call, binding, run);
    const result = authorizedPolicy && binding.service.spawnChildRunAuthorized
      ? await binding.service.spawnChildRunAuthorized(identity, input, authorizedPolicy)
      : await binding.service.spawnChildRun(identity, input);
    const target = binding.targets.find((candidate) => candidate.agent_id === params.target_agent_id);
    if (result.delegation.status === "policy_denied" || !result.child_run_id) {
      return {
        modelResult: {
          ok: false,
          tool: call.name,
          target_agent_id: params.target_agent_id,
          target_name: target?.name ?? params.target_agent_id,
          delegation_id: result.delegation.id,
          child_run_id: result.child_run_id,
          status: result.delegation.status,
          error: "Delegation was blocked by policy.",
        },
        summary: {
          tool_name: call.name,
          ok: false,
          error_code: "delegation_policy_denied",
          target_agent_id: params.target_agent_id,
          delegation_id: result.delegation.id,
          child_run_id: result.child_run_id,
          delegation_status: result.delegation.status,
          policy_decision_record_id: result.policy_decision_record_id,
        },
      };
    }
    const isolated = run.workspace_location_id
      && (run.contract_snapshot_json as { execution_workspace_version?: number })?.execution_workspace_version === 1;
    const message = params.continuation
      ? "Child Run created for the requested write continuation. The Host checks whether it can resume the previous session in its assigned worktree. Yield with agent.wait_for_results so the child can start."
      : isolated
        ? "Child run created in an independent workspace. After the parent yields and saves its checkpoint, independent children can execute together subject to dependencies, Host capacity and existing quotas. Yield with agent.wait_for_results; successful child integration is adopted by the parent before it resumes. Do not fabricate child results."
        : "Child run created. It starts after the parent yields or finishes, subject to FIFO, Host capacity and workspace access. Delegate all independent readers with workspace_access=read, then call agent.wait_for_results to yield; keeping the parent running does not start its children. Use agent.list_runs to inspect scheduling waits. Do not fabricate child results.";
    return {
      modelResult: {
        ok: true,
        tool: call.name,
        target_agent_id: params.target_agent_id,
        target_name: target?.name ?? params.target_agent_id,
        delegation_id: result.delegation.id,
        child_run_id: result.child_run_id,
        status: result.delegation.status,
        workspace_access: params.workspace_access,
        workspace_concurrency: isolated ? "isolated_workspace" : params.workspace_access === "read" ? "shared_read" : "exclusive_write",
        message,
      },
      summary: {
        tool_name: call.name,
        ok: true,
        target_agent_id: params.target_agent_id,
        delegation_id: result.delegation.id,
        child_run_id: result.child_run_id,
        delegation_status: result.delegation.status,
        workspace_access: params.workspace_access,
        policy_decision_record_id: result.policy_decision_record_id,
      },
    };
  } catch (error) {
    return {
      modelResult: {
        ok: false,
        tool: call.name,
        error: error instanceof Error ? error.message : "Agent delegation failed.",
      },
      summary: {
        tool_name: call.name,
        ok: false,
        error_code: "agent_delegate_tool_call_failed",
        error_message: error instanceof Error ? error.message : "Agent delegation failed.",
      },
    };
  }
}

export function agentDelegatePolicyInput(call: CanonicalToolCall, binding: AgentDelegationToolBinding, run: AgentRunRecord) {
  const params = parseAgentDelegateArguments(call.arguments_json, binding.targets);
  const identity: AgentGroupIdentity = { spaceId: run.space_id, userId: run.instructed_by_user_id as string };
  const input: SpawnChildRunInput = {
    space_id: run.space_id,
    group_id: run.run_group_id as string,
    parent_run_id: run.id,
    root_run_id: run.root_run_id as string,
    requesting_agent_id: run.agent_id,
    target_agent_id: params.target_agent_id,
    manager_user_id: run.instructed_by_user_id as string,
    instruction: params.instruction,
    reason: params.reason ?? "agent_delegate_tool",
    budget_json: params.budget,
    context_policy_json: params.context,
    workspace_access: params.workspace_access,
    ...(params.review ? { review: params.review } : {}),
    ...(params.continuation ? { continuation: params.continuation } : {}),
    ...(params.model ? { model: params.model } : {}),
    ...(params.effort ? { effort: params.effort } : {}),
    ...(params.several_clones_quote ? { several_clones_quote: params.several_clones_quote } : {}),
    tool_call_id: call.id,
  };
  return { params, identity, input };
}

async function runAgentWaitForResultsToolCall(
  call: CanonicalToolCall,
  binding: AgentDelegationToolBinding,
  run: AgentRunRecord,
): Promise<SystemActionDispatchResult> {
  try {
    if (!binding.pool) throw new Error("agent.wait_for_results requires room database access.");
    const params = await parseAgentWaitArguments(call.arguments_json);
    const groups = new PgAgentGroupRepository(binding.pool);
    const runs = new PgRunRepository(binding.pool);
    const dependencies = await dependencyRunsForWait({
      groups,
      runs,
      run,
      scope: params.scope,
      explicitRunIds: params.run_ids,
      targetAgentIds: params.target_agent_ids,
    });
    if (dependencies.length === 0) {
      return {
        modelResult: {
          ok: false,
          tool: call.name,
          status: "no_dependencies",
          error: "No matching room runs were found to wait for.",
        },
        summary: {
          tool_name: call.name,
          ok: false,
          status: "no_dependencies",
          scope: params.scope,
        },
      };
    }

    const dependsOnRunIds = dependencies.map((dependency) => dependency.id);
    let waitState;
    try {
      waitState = await runs.parkRunForDependencyResults({
        run_id: run.id,
        space_id: run.space_id,
        run_group_id: run.run_group_id as string,
        scope: params.scope,
        reason: params.reason,
        resume_instruction: params.resume_instruction,
        depends_on_run_ids: dependsOnRunIds,
        paused_at: new Date().toISOString(),
      });
    } catch (error) {
      // The durable park is what makes the turn stop. Without it the Run keeps
      // going with its dependencies unresolved, which is the one way an Agent
      // can answer as though it had waited. Name it separately so it lands in
      // the Run's governed-tool evidence and settles the Run `degraded`, rather
      // than reading as an ordinary tool failure the model may shrug off.
      return {
        modelResult: {
          ok: false,
          tool: call.name,
          status: "park_failed",
          error: "This Run could not be paused to wait for the delegated results, so they are still unresolved.",
        },
        summary: {
          tool_name: call.name,
          ok: false,
          error_code: "agent_wait_for_results_park_failed",
          error_message: error instanceof Error ? error.message : "Parking the Run for dependency results failed.",
          depends_on_run_ids: dependsOnRunIds,
        },
      };
    }
    if (waitState.status === "ready") {
      const incremental = params.scope === "own_delegations";
      const seen = new Set(incremental ? waitState.delivered_run_ids : []);
      const unread = dependsOnRunIds.filter(id => !seen.has(id));
      const completed = (await Promise.all(unread.map(id => runs.getAgentRun(run.space_id, id))))
        .filter((dependency): dependency is NonNullable<typeof dependency> => Boolean(dependency));
      const released = await waitResults(binding, run, completed);
      const claimed = incremental ? await runs.claimReadyResults(run.space_id, run.id,
        released.filter(row => row.result !== SCOPED_NOTE_WITHHELD).map(row => String(row.run_id))) : null;
      const results = released.filter(row => !claimed || row.result === SCOPED_NOTE_WITHHELD || claimed.has(String(row.run_id)));
      if (incremental) {
        const budget = resultBudget(results.length);
        for (const row of results) {
          if (typeof row.prompt === "string") row.prompt = excerpt(row.prompt, budget.task);
          if (typeof row.result === "string" && row.result !== SCOPED_NOTE_WITHHELD) row.result = excerpt(row.result, budget.report);
        }
      }
      const omitted = incremental ? dependsOnRunIds.length - unread.length + released.length - results.length : 0;
      return {
        modelResult: {
          ok: true,
          tool: call.name,
          status: "ready",
          results,
          ...(omitted ? { already_delivered: omitted, reread: "Use scope=run_ids to request an earlier result by id." } : {}),
        },
        summary: {
          tool_name: call.name,
          ok: true,
          status: "ready",
          scope: params.scope,
          omitted_results: omitted,
          returned_results: results.length,
          depends_on_run_ids: dependsOnRunIds,
        },
      };
    }
    if (waitState.status !== "waiting") {
      const status = waitState.status;
      return {
        modelResult: {
          ok: false,
          tool: call.name,
          status,
          error: status === "run_not_running"
            ? `This Run can no longer wait for results (status=${waitState.current_status ?? "unknown"}).`
            : status === "dependency_cycle"
              ? "Those Runs are themselves waiting for this Run's result, so neither could ever finish. Answer without waiting for them."
              : "The selected dependency Runs changed before the wait could be persisted.",
        },
        summary: {
          tool_name: call.name,
          ok: false,
          status,
          depends_on_run_ids: dependsOnRunIds,
        },
      };
    }

    const statusByRunId = new Map(waitState.dependency_statuses.map((dependency) => [dependency.id, dependency.status]));
    const pendingRunIds = dependsOnRunIds.filter((runId) => {
      const status = statusByRunId.get(runId);
      return status === undefined || !isHardTerminalRunStatus(status);
    });
    // A durable park delivers the whole new batch at wake. Sending the
    // terminal subset here too used to replay it on both sides of the wait.
    const readyDependencyRunIds = params.scope === "own_delegations" ? [] : dependencies
      .filter((dependency) => isHardTerminalRunStatus(statusByRunId.get(dependency.id) ?? dependency.status))
      .map((dependency) => dependency.id);
    const readyRuns = await Promise.all(readyDependencyRunIds.map((runId) =>
      runs.getAgentRun(run.space_id, runId),
    ));
    const currentReadyResults = await waitResults(binding,run,readyRuns
      .filter((dependency): dependency is AgentRunRecord =>
        dependency !== null && isHardTerminalRunStatus(dependency.status)));

    return {
      modelResult: {
        ok: true,
        tool: call.name,
        status: "waiting",
        scope: params.scope,
        reason: params.reason,
        resume_instruction: params.resume_instruction,
        depends_on_run_ids: params.scope === "own_delegations" ? pendingRunIds : dependsOnRunIds,
        pending_run_ids: pendingRunIds,
        ready_results: currentReadyResults,
      },
      summary: {
        tool_name: call.name,
        ok: true,
        status: "waiting",
        scope: params.scope,
        depends_on_run_ids: dependsOnRunIds,
        pending_run_ids: pendingRunIds,
      },
    };
  } catch (error) {
    return {
      modelResult: {
        ok: false,
        tool: call.name,
        error: error instanceof Error ? error.message : "Waiting for agent results failed.",
      },
      summary: {
        tool_name: call.name,
        ok: false,
        error_code: "agent_wait_for_results_tool_call_failed",
        error_message: error instanceof Error ? error.message : "Waiting for agent results failed.",
      },
    };
  }
}

function parseAgentDelegateArguments(
  argumentsJson: string,
  targets: readonly AgentDelegationTarget[],
): {
  target_agent_id: string;
  instruction: string;
  reason: string | null;
  budget: Record<string, unknown>;
  context: Record<string, unknown>;
  workspace_access: "read" | "write";
  review?: { previous_run_id?: string };
  continuation?: { previous_run_id: string };
  model?: string;
  effort?: string;
  several_clones_quote?: string;
} {
  let raw: unknown;
  try {
    raw = JSON.parse(argumentsJson || "{}");
  } catch {
    throw new Error("Tool arguments must be valid JSON.");
  }
  const record = protocol.RuntimeDelegationOutputItemSchema.parse(raw);
  const targetAgentId = stringValue(record.target_agent_id);
  if (!targetAgentId) throw new Error("target_agent_id is required.");
  if (!targets.some((target) => target.agent_id === targetAgentId)) {
    throw new Error("target_agent_id must be one of the available targets.");
  }
  const instruction = stringValue(record.instruction);
  if (!instruction) throw new Error("instruction is required.");
  return {
    target_agent_id: targetAgentId,
    instruction,
    reason: stringValue(record.reason),
    budget: recordValue(record.budget),
    context: recordValue(record.context),
    workspace_access: record.workspace_access,
    ...(record.review ? { review: record.review } : {}),
    ...(record.continuation ? { continuation: record.continuation } : {}),
    ...(record.model ? { model: record.model } : {}),
    ...(record.effort ? { effort: record.effort } : {}),
    ...(record.several_clones_quote ? { several_clones_quote: record.several_clones_quote } : {}),
  };
}

async function parseAgentWaitArguments(argumentsJson: string): Promise<{
  scope: "current_turn" | "own_delegations" | "run_ids";
  run_ids: string[];
  target_agent_ids: string[];
  reason: string | null;
  resume_instruction: string | null;
}> {
  let raw: unknown;
  try {
    raw = JSON.parse(argumentsJson || "{}");
  } catch {
    throw new Error("Tool arguments must be valid JSON.");
  }
  const parsed = protocol.AgentWaitForResultsInputSchema.safeParse(raw);
  if (!parsed.success) throw new Error(parsed.error.message);
  const record = parsed.data;
  const rawScope = record.scope;
  const scope = rawScope === "current_turn" || rawScope === "run_ids"
    ? rawScope
    : "own_delegations";
  const runIds = record.run_ids ?? [];
  if (scope === "run_ids" && runIds.length === 0) {
    throw new Error("run_ids is required when scope is run_ids.");
  }
  return {
    scope,
    run_ids: runIds,
    target_agent_ids: record.target_agent_ids ?? [],
    reason: record.reason ?? null,
    resume_instruction: record.resume_instruction ?? null,
  };
}

async function dependencyRunsForWait(input: {
  groups: PgAgentGroupRepository;
  runs: PgRunRepository;
  run: AgentRunRecord;
  scope: "current_turn" | "own_delegations" | "run_ids";
  explicitRunIds: readonly string[];
  targetAgentIds: readonly string[];
}): Promise<AgentRunRecord[]> {
  const ids = await dependencyRunIdsForWait(input);
  const targetFilter = new Set(input.targetAgentIds);
  const dependencies: AgentRunRecord[] = [];
  for (const runId of ids) {
    if (runId === input.run.id) continue;
    const dependency = await input.runs.getRun(input.run.space_id, runId);
    if (!dependency) continue;
    if (dependency.execution_kind !== "agent") continue;
    if (dependency.run_group_id !== input.run.run_group_id) continue;
    if (input.run.root_run_id && dependency.root_run_id && dependency.root_run_id !== input.run.root_run_id) continue;
    if (targetFilter.size > 0 && !targetFilter.has(dependency.agent_id)) continue;
    dependencies.push(dependency);
  }
  const seen = new Set<string>();
  return dependencies.filter((dependency) => {
    if (seen.has(dependency.id)) return false;
    seen.add(dependency.id);
    return true;
  });
}

async function dependencyRunIdsForWait(input: {
  groups: PgAgentGroupRepository;
  run: AgentRunRecord;
  scope: "current_turn" | "own_delegations" | "run_ids";
  explicitRunIds: readonly string[];
}): Promise<string[]> {
  if (input.scope === "run_ids") return [...input.explicitRunIds];
  if (input.scope === "own_delegations") {
    const delegations = await input.groups.listDelegationsForParent({
      space_id: input.run.space_id,
      parent_run_id: input.run.id,
    });
    return delegations
      .map((delegation) => delegation.child_run_id)
      .filter((runId): runId is string => typeof runId === "string" && runId.length > 0);
  }
  if (!input.run.run_group_id) return [];
  const parentMessageId = await input.groups.findTurnParentMessageIdForRun({
    space_id: input.run.space_id,
    group_id: input.run.run_group_id,
    run_id: input.run.id,
  });
  if (!parentMessageId) return [];
  const message = await input.groups.getMessage(input.run.space_id, parentMessageId);
  return stringArrayValue(recordValue(message?.metadata_json).recipient_run_ids);
}

async function waitResults(binding: AgentDelegationToolBinding, receiver: AgentRunRecord, completed: AgentRunRecord[]) {
  const results: Record<string,unknown>[] = [];
  for (const run of completed) {
    const result = waitResultForRun(run);
    if (typeof result.prompt === "string" && hasScopedPrompt(result.prompt)) result.prompt = null;
    if (binding.pool && await scopedRunHasNotes(binding.pool,run.space_id,run.id)) {
      const released = await withQueryableTransaction(binding.pool, tx =>
        scopedToolRelease(tx,receiver,[run.id],binding.config,{record:true}));
      if (!released) {
        result.prompt = null;
        result.result = SCOPED_NOTE_WITHHELD;
      }
    }
    results.push(result);
  }
  return results;
}

function waitResultForRun(run: AgentRunRecord): Record<string, unknown> {
  return {
    run_id: run.id,
    agent_id: run.agent_id,
    agent_name: stringValue(run.agent_name),
    status: run.status,
    // The task, not the prompt: a Room turn's prompt carries that Agent's own
    // persona and the notes it learned there, which the Agent reading this
    // result is not the audience for (ADR 0003 §4).
    prompt: runAssignedTaskExcerpt(run),
    result: terminalRunResultSummary(run),
  };
}

function targetLabel(target: AgentDelegationTarget): string {
  const capabilityText = capabilitySummary(target.capabilities_json);
  if (target.own_clone) return `yourself, as an independent clone (id: ${target.agent_id})`;
  return `${target.name} (${target.role}, id: ${target.agent_id})${capabilityText ? ` — ${capabilityText}` : ""}`;
}

function capabilitySummary(value: unknown): string {
  const record = recordValue(value);
  const parts: string[] = [];
  const description = stringValue(record.description);
  const roleInstruction = stringValue(record.role_instruction);
  if (description) parts.push(`description: ${description}`);
  if (roleInstruction) parts.push(`role: ${roleInstruction}`);
  const capabilities = Array.isArray(record.capabilities) ? record.capabilities : [];
  const rendered = capabilities
    .map((item) => {
      if (typeof item === "string") return item;
      const itemRecord = recordValue(item);
      return stringValue(itemRecord.name)
        ?? stringValue(itemRecord.id)
        ?? stringValue(itemRecord.key)
        ?? stringValue(itemRecord.capability_key)
        ?? null;
    })
    .filter((item): item is string => Boolean(item));
  if (rendered.length > 0) parts.push(`capabilities: ${rendered.slice(0, 8).join(", ")}`);
  const summary = parts.join("; ");
  return summary.length <= 600 ? summary : `${summary.slice(0, 597)}...`;
}

function requiredDatabaseUrl(config: ServerConfig): string {
  if (!config.databaseUrl) {
    throw new Error("Agent delegation tools require SERVER_DATABASE_URL");
  }
  return config.databaseUrl;
}

function recordValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function stringArrayValue(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value
    .map((item) => typeof item === "string" ? item.trim() : "")
    .filter((item) => item.length > 0))];
}

function terminalRunResultSummary(run: AgentRunRecord): string {
  const envelope = recordValue(run.output_json);
  const output = recordValue(envelope.result);
  const text = stringValue(envelope.summary)
    ?? stringValue(output.result_summary);
  if (text) return truncateResultSummary(text);

  const error = recordValue(run.error_json);
  const errorText = stringValue(error.error_text)
    ?? stringValue(error.error_message)
    ?? stringValue(run.error_message);
  if (errorText) return truncateResultSummary(errorText);

  if (run.status === "succeeded") return "Run completed successfully without display output.";
  if (run.status === "cancelled") return "Run was cancelled.";
  if (run.status === "degraded") return "Run completed with degraded status.";
  return "Run failed without display output.";
}

function truncateResultSummary(value: string): string {
  return value.length <= 2_000 ? value : `${value.slice(0, 1_997)}...`;
}
