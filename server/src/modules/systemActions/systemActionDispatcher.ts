import { operationPluginEnabled } from "../plugins/operationEnablement.js";
import { pluginRoleAgentRefusal } from "../plugins/agentRoleAdmission.js";
import {operationRuntime} from './operations/runtime.js';
import {dispatchRunOperation, runOperationInputJsonSchema} from '../runs/operationToolDispatch.js';
import {OperationError} from "./operations/errors.js";
import {defaultActionEventSink} from '../runs/actionEvents.js';
import { createHash, randomUUID } from "node:crypto";
import type {
  CanonicalToolCall,
  CanonicalToolDefinition,
} from "@rainver/protocol";
import { PERSONAL_ACCOUNT_READ_ACTION, systemActionInputJsonSchema } from "@rainver/protocol";
import type {
  RegisteredSystemActionDefinition as SystemActionDefinition,
  SystemActionId,
  SystemActionPolicyResource,
} from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import {
  resolveAgentDelegationToolBinding,
  runAgentRoomToolCall,
  agentDelegatePolicyInput,
  type AgentDelegationToolDeps,
} from "../runs/managedAgentDelegationTools.js";
import {
  resolveRetrievalToolBinding,
  type RetrievalToolDeps,
  runRetrievalToolCall,
  validateRetrievalToolInput,
  RetrievalToolInputError,
  type ResolvedRetrievalToolBinding,
} from "../runs/managedRetrievalTools.js";
import type { AgentRunRecord } from "../runs/repository.js";
import { getDbPool } from "../../db/pool.js";
import { loadSystemActionRegistry } from "./registry.js";
import { SystemActionGateway, SystemActionGatewayError, type SystemActionExecutor } from "./gateway.js";
import { enforceRetrievalToolCallPolicy, type RetrievalToolPolicyAction } from "../retrieval/tool/policy.js";
import { loadActionRegistry } from "../policy/actionRegistry.js";
import { enforce } from "../policy/service.js";
import { assembleRunInputEnvelope } from "../runs/runInputEnvelope.js";
import { canWriteGmailDerivedProjectContent, sensitiveTaintEgressContext } from "../plugins/egress.js";
import { ActionApprovalGrantService } from "../policy/actionApprovalGrantService.js";
import { registerModuleSystemActionExecutors } from "./executorRegistry.js";
import { memoryPolicyContext } from "../memory/memoryPolicyContext.js";
import { effectiveRunTrigger } from "./effectiveRunTrigger.js";
import type { SystemActionDispatchResult } from "./toolResult.js";

export interface SystemActionDispatcherDeps extends RetrievalToolDeps {
  agentDelegationTools?: AgentDelegationToolDeps;
  actionEventSink?: (eventType: "action_invoked" | "action_completed", call: CanonicalToolCall, metadata?: Record<string, unknown>) => Promise<void>;
}

const NOT_GRANTED_MESSAGE = "This action is not available to this Run. Read rainver list; do not guess another action name or replay a write.";

/**
 * Run-scoped single-call entry point over `SystemActionGateway`: grants,
 * dispatch, and a normalized result. ACP runtimes call this through the Host
 * daemon tool transport; the Server never owns the surrounding model loop.
 */
export class SystemActionDispatcher {
  private constructor(
    private readonly run: AgentRunRecord,
    private readonly config: ServerConfig,
    private readonly definitions: ReadonlyMap<string,SystemActionDefinition>,
    private readonly actionEvents: SystemActionDispatcherDeps['actionEventSink'],
    private readonly gateway: SystemActionGateway,
    private readonly recordRefusedAction: (
      call: CanonicalToolCall,
      errorCode: string,
      errorMessage: string,
    ) => Promise<void>,
    readonly retrieval: ResolvedRetrievalToolBinding | null,
    readonly delegation: Awaited<ReturnType<typeof resolveAgentDelegationToolBinding>>,
    readonly genericDefinitions: CanonicalToolDefinition[],
    readonly researchDefinitions: CanonicalToolDefinition[],
  ) {}

  static async create(
    config: ServerConfig,
    run: AgentRunRecord,
    deps: SystemActionDispatcherDeps = {},
  ): Promise<SystemActionDispatcher> {
    const [retrieval, delegation] = await Promise.all([
      resolveRetrievalToolBinding(config, run, deps),
      resolveAgentDelegationToolBinding(config, run, deps.agentDelegationTools),
    ]);
    const loaded = await loadSystemActionRegistry(config);
    const registry=new Map(loaded);
    const executors = new Map<SystemActionId, SystemActionExecutor>();
    const grantedActionIds = new Set(
      assembleRunInputEnvelope(run).tool_grants.map((grant) => grant.action_id),
    );
    // Only this Run's granted plugin tools are offered, each plugin's enablement
    // read once. Every call and release still rechecks it live.
    const pluginEnabled=new Map<string,Promise<boolean>>();
    for(const d of loaded.values())if(d.id.startsWith('plugin.')){
      const pluginId=d.id.split('.')[1]!;
      if(grantedActionIds.has(d.id)&&config.databaseUrl&&run.instructed_by_user_id&&!pluginEnabled.has(pluginId))
        pluginEnabled.set(pluginId,operationPluginEnabled(getDbPool(config.databaseUrl),pluginId,run.space_id,run.instructed_by_user_id,config));
      if(!grantedActionIds.has(d.id)||!await pluginEnabled.get(pluginId))registry.delete(d.id);
    }

    const genericRegistryDefinitions = [...registry.values()]
      .filter(
        (definition) =>
          definition.agent_tool_surface === "generic" &&
          grantedActionIds.has(definition.id),
      );
    const genericDefinitions: CanonicalToolDefinition[] = genericRegistryDefinitions
      .map((definition) => ({ name: definition.id, description: definition.description, input_schema: runOperationInputJsonSchema(run, definition) }));
    const researchRegistryDefinitions = [...registry.values()]
      .filter((definition) => definition.agent_tool_surface === "research" && grantedActionIds.has(definition.id));
    const researchAcquisitionDefinitions: CanonicalToolDefinition[] = researchRegistryDefinitions
      .map((definition) => ({ name: definition.id, description: definition.description, input_schema: systemActionInputJsonSchema(definition) }));
    const permitted = new Set(
      [...registry.values()]
        .filter(
          (definition) =>
            grantedActionIds.has(definition.id) &&
            definition.visibility.has("agent_tool") &&
            definition.allowed_actor_types.includes("agent"),
        )
        .map((definition) => definition.id),
    );
    if (retrieval) {
      retrieval.toolDefinitions = retrieval.toolDefinitions.filter((tool) => permitted.has(tool.name));
    }
    if (delegation) {
      delegation.toolDefinitions = delegation.toolDefinitions.filter((tool) => permitted.has(tool.name));
    }
    const permittedGenericDefinitions = genericDefinitions.filter((tool) => permitted.has(tool.name));
    const permittedResearchAcquisitionDefinitions = researchAcquisitionDefinitions.filter((tool) => permitted.has(tool.name));

    registerModuleSystemActionExecutors(executors, config, run, {
      generic: permittedGenericDefinitions.length > 0,
      researchAcquisition: permittedResearchAcquisitionDefinitions.length > 0,
    }, {
      messageId: triggeringMessageId(run.model_override_json),
    });

    const actionEvents = deps.actionEventSink ?? defaultActionEventSink(config, run);
    const actor = {
      spaceId: run.space_id,
      instructedByUserId: run.instructed_by_user_id as string,
      agentId: run.agent_id,
      runId: run.id,
    };

    if (retrieval) {
      for (const definition of registry.values()) {
        if (definition.policy_adapter !== "retrieval") continue;
        executors.set(definition.id as SystemActionId, async (input, context) => {
          const result = await runRetrievalToolCall(
            { id: definition.id, name: definition.id, arguments_json: JSON.stringify(input) },
            retrieval,
            actor,
            run,
          );
          result.summary.policy_decision_record_id = context.policy_decision?.policy_decision_record_id ?? null;
          return result;
        });
      }
    }
    if (delegation) {
      for (const tool of delegation.toolDefinitions) {
        executors.set(tool.name as SystemActionId, async (input, context) =>
          runAgentRoomToolCall(
            { id: delegationCallId(context.idempotency_key), name: tool.name, arguments_json: JSON.stringify(input) },
            delegation,
            run,
            context.policy_decision?.details as never,
          ),
        );
      }
    }

    // Policy enforcement has already happened in the Dispatcher's adapter
    // before any executor runs. Executors receive the resulting decision only
    // when their domain call needs its durable decision-record metadata.
    const policyRegistry = await loadActionRegistry(config);
    const emitActionEvent = async (
      definition: { id: string; policy_action: string },
      eventType: "action_invoked" | "action_completed",
      context: { idempotency_key?: string | null },
      metadata: Record<string, unknown> = {},
    ) => {
      if (!actionEvents) return;
      try {
        await actionEvents(eventType, { id: context.idempotency_key ?? definition.id, name: definition.id, arguments_json: "{}" }, metadata);
      } catch (error) {
        if (policyRegistry.get(definition.policy_action)?.record_failure_mode === "fail_closed") throw error;
      }
    };

    /**
     * A refusal that never reaches the gateway still has to leave Run
     * evidence. `governedToolDegradation` folds failed `action_completed`
     * events into the Run's terminal status, so an ungranted tool that
     * returned early wrote nothing and the Run finished clean. This reuses
     * the same sink and the same event shape rather than adding a second
     * writer.
     */
    const recordRefusedAction = async (
      call: CanonicalToolCall,
      errorCode: string,
      errorMessage: string,
    ): Promise<void> => {
      try {
        await emitActionEvent(
          { id: call.name, policy_action: registry.get(call.name as SystemActionId)?.policy_action ?? "" },
          "action_completed",
          { idempotency_key: call.id },
          { ok: false, error_code: errorCode, error_message: errorMessage },
        );
      } catch {
        // The refusal itself is the authoritative answer to the runtime; a
        // fail-closed record mode cannot turn an already-denied call into a
        // thrown dispatch.
      }
    };

    const gateway = new SystemActionGateway(
      executors,
      (definition, input, context) => {
        if(definition.id==='source.material.submit'||definition.id==='source.material.investigate'){
          if(!definition.policy_resource)throw new Error('Material action requires its registered policy resource');
          const bound=(run.contract_snapshot_json as {workflow_input_json?:{source_goal?:{goal_id?:string};material_processing?:{item_id:string}}})?.workflow_input_json;
          const item=bound?.material_processing?.item_id;
          const scoped:typeof definition={...definition,policy_action:item?'source.item_update':'source.goal.manage',policy_resource:{...definition.policy_resource,resource_type:item?'source_item':'source_goal',resource_id_input_field:item?'item_id':'goal_id'}};
          return enforcePolicyForAction(config,scoped,{...(item?{item_id:item}:{goal_id:bound?.source_goal?.goal_id})},run,retrieval,actor,delegation,context);
        }
        return enforcePolicyForAction(config,definition,input,run,retrieval,actor,delegation,context);
      },
      {
        invalidInputExecutors:new Map([['source.material.submit',async(input)=>{const {submitMaterialResults}=await import('../sources/materialProcessing/submission.js');return submitMaterialResults(config,run,input);}]]),
        onValidated: (definition, _input, context) => emitActionEvent(definition, "action_invoked", context),
        onCompleted: async (definition, result, context) => {
          // These executors commit their attempt-bound receipt before acknowledging it.
          if (definition.id === "project.reading.read_public" || definition.id === PERSONAL_ACCOUNT_READ_ACTION) return;
          await emitActionEvent(definition, "action_completed", context, {
            policy_decision_record_id: result.policy_decision_record_id,
            ...((result.output as { summary?: Record<string, unknown> }).summary ?? {}),
          });
        },
        onFailed: (definition, error, context) =>
          emitActionEvent(definition, "action_completed", context, {
            ok: false,
            error_code: (error as { code?: string }).code ?? "system_action_failed",
            error_message: error instanceof Error ? error.message.slice(0, 2_000) : null,
            policy_decision_record_id: (error as { policy_decision_record_id?: string | null }).policy_decision_record_id ?? null,
          }),
      },
    );

    return new SystemActionDispatcher(
      run,
      config,
      registry,
      actionEvents,
      gateway,
      recordRefusedAction,
      retrieval,
      delegation,
      permittedGenericDefinitions,
      permittedResearchAcquisitionDefinitions,
    );
  }

  /**
   * Every action definition granted to this Run, with model-facing schemas.
   * Retrieval definitions are contributed only by an explicitly enabled,
   * policy-authorized retrieval binding.
   */
  listGrantedDefinitions(): CanonicalToolDefinition[] {
    const retrievalDefinitions = this.retrieval?.toolDefinitions ?? [];
    return [
      ...retrievalDefinitions,
      ...(this.delegation?.toolDefinitions ?? []),
      ...this.genericDefinitions,
      ...this.researchDefinitions,
    ];
  }

  async dispatch(call: CanonicalToolCall): Promise<SystemActionDispatchResult> {

    if (!this.listGrantedDefinitions().some(tool => tool.name === call.name)) {
      await this.recordRefusedAction(call, "system_action_not_granted", NOT_GRANTED_MESSAGE);
      return {
        modelResult: {
          ok: false,
          tool: call.name,
          error_code: "system_action_not_granted",
          error: NOT_GRANTED_MESSAGE,
        },
        summary: {
          tool_name: call.name,
          ok: false,
          error_code: "system_action_not_granted",
        },
      };
    }
    // A plugin's companion Agent acts only where its plugin's work is set up now, through
    // every action, gateway ones (retrieval, delegation) included (`plugins/agentRoleAdmission.ts`).
    const companion = this.config.databaseUrl
      ? await pluginRoleAgentRefusal(getDbPool(this.config.databaseUrl), this.config, this.run)
      : null;
    if (companion) {
      await this.recordRefusedAction(call, companion.error_code, companion.error_message);
      return {
        modelResult: { ok: false, tool: call.name, error_code: companion.error_code, error: companion.error_message },
        summary: { tool_name: call.name, ok: false, error_code: companion.error_code },
      };
    }
    let input: unknown;
    try {
      input = JSON.parse(call.arguments_json || "{}");
    } catch {
      input = {};
    }
    try {
      const definition=this.definitions.get(call.name);
      if(definition?.execution){
        const runtime=await operationRuntime(this.config);
        const result=await dispatchRunOperation(this.config,this.run,
          {id:call.id,name:call.name,arguments:input},definition,
          (actor, resolvedInput)=>runtime.execute(call.name,resolvedInput,actor,call.id,call.id),this.actionEvents);
        return {modelResult:result.body,summary:result.summary};
      }
      const dispatched = await this.gateway.dispatch(call.name, input, {
        actor: { type: "agent", space_id: this.run.space_id, agent_id: this.run.agent_id, user_id: this.run.instructed_by_user_id, run_id: this.run.id },
        visibility: "agent_tool",
        idempotency_key: call.id,
      });
      return dispatched.output as SystemActionDispatchResult;
    } catch (error) {
      return toolCallFailureResult(call, error);
    }
  }
}

/**
 * The key a delegation is replayed by: this call's own idempotency key, so a
 * retry of the call replays it and a second call makes a second delegation.
 * The tool name would make every delegation of a Run replay its first. Bounded
 * to the column (128) by hashing a longer key; with no key there is no replay.
 */
function delegationCallId(idempotencyKey: string | null | undefined): string {
  if (!idempotencyKey) return randomUUID();
  return idempotencyKey.length <= 128 ? idempotencyKey : createHash("sha256").update(idempotencyKey).digest("hex");
}

function triggeringMessageId(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const chatTurn = (value as Record<string, unknown>).chat_turn;
  if (!chatTurn || typeof chatTurn !== "object" || Array.isArray(chatTurn)) return null;
  const messageId = (chatTurn as Record<string, unknown>).user_message_id;
  return typeof messageId === "string" && messageId.trim() ? messageId : null;
}

/**
 * `agent.delegate` and retrieval keep an explicit custom adapter — their
 * enforcement genuinely differs (group budget/lineage; domain enablement).
 * Every other agent-visible action declares `policy_resource`: the
 * generic adapter below reads it declaratively instead of a hand-written
 * `if (definition.id === ...)` branch, so adding one more declarative
 * action means adding metadata to its definition, not another branch here.
 */
async function enforcePolicyForAction(
  config: ServerConfig,
  definition: SystemActionDefinition,
  input: unknown,
  run: AgentRunRecord,
  retrieval: ResolvedRetrievalToolBinding | null,
  actor: { spaceId: string; instructedByUserId: string; agentId: string; runId: string },
  delegation: Awaited<ReturnType<typeof resolveAgentDelegationToolBinding>>,
  context: { idempotency_key?: string | null },
) {
  if (definition.policy_adapter === "agent_delegate" && delegation?.service.preflightSpawnChildRunPolicy) {
    const call = { id: delegationCallId(context.idempotency_key), name: definition.id, arguments_json: JSON.stringify(input) };
    const prepared = agentDelegatePolicyInput(call, delegation, run);
    const decision = await delegation.service.preflightSpawnChildRunPolicy(prepared.identity, prepared.input);
    return {
      allowed: decision.status === "allow",
      policy_decision_record_id: decision.policy_decision_record_id ?? null,
      reason: decision.message ?? undefined,
      details: decision,
    };
  }

  if (definition.policy_adapter === "retrieval") {
    try {
      validateRetrievalToolInput(definition.id, input, retrieval?.personalAssistant === true);
    } catch (error) {
      // The personal Assistant's `mode` names its field and what is accepted (`RetrievalToolInputError`), never the
      // value received; any other Agent's input error keeps its generic form.
      if (error instanceof RetrievalToolInputError) {
        throw new SystemActionGatewayError(
          "system_action_invalid_input",
          `Invalid retrieval tool input: ${error.message}`,
          null,
          {fields:[{field:error.field,code:error.code}],guidance:`Read rainver describe ${definition.id} and correct these fields: mode is one of ${error.modes.join(", ")}, or omitted. Do not automatically replay a write.`},
        );
      }
      // Retrieval's `input_schema` in the registry stays the generic
      // `objectInput`. Its real schema is dynamic per binding, so this is the
      // one action family whose input validation happens here instead of
      // the gateway's own `input_schema.safeParse`. Code it the same way
      // that check would, rather than falling through to a generic failure.
      throw new SystemActionGatewayError(
        "system_action_invalid_input",
        "Invalid retrieval tool input. Describe the listed action before correcting its input.",
        null,
        {fields:[{field:'$',code:'custom'}],guidance:`Read rainver describe ${definition.id} and correct the input. Do not automatically replay a write.`},
      );
    }
    const domain = definition.id.startsWith("memory.")
      ? "memory"
      : definition.id.startsWith("project.")
        ? "project_public_summary"
        : definition.id.startsWith("source.")
          ? "source"
          : "knowledge";
    const decision = await enforceRetrievalToolCallPolicy({
      // `policyDatabaseUrl` is not a copy of the server's URL: a
      // test-injected retrieval service deliberately sets it to null to mean
      // "no policy database". Honour that when a binding exists, and use the
      // server's own URL when there is none — a model-invented retrieval call
      // on a run that owns no retrieval tool is denied before any executor
      // runs, and that denial is still a decision worth recording.
      databaseUrl: retrieval ? retrieval.policyDatabaseUrl : config.databaseUrl,
      actor,
      action: definition.id as RetrievalToolPolicyAction,
      domain,
      domainEnabled: Boolean(retrieval?.services[domain as keyof typeof retrieval.services]),
      surface: "managed_run_system_action_gateway",
    });
    return {
      allowed: decision.allowed,
      policy_decision_record_id: decision.policy_decision_record_id,
      reason: decision.message,
      details: decision,
    };
  }

  if (definition.policy_adapter === "declared_resource" && definition.policy_resource && config.databaseUrl) {
    return enforceDeclaredResourcePolicy(config.databaseUrl, definition, definition.policy_resource, input, run, config);
  }

  return { allowed: false, reason: "No canonical policy adapter is registered for this action" };
}

/**
 * The `declared_resource` adapter: the action names the resource it writes,
 * and the policy layer decides against that resource rather than against the
 * action alone. The Run's context is flattened into the rule context here, and
 * the origin it carries is the **effective** one — a delegated child is judged
 * by what started the chain (`effectiveRunTrigger`).
 */
export async function enforceDeclaredResourcePolicy(
  databaseUrl: string,
  definition: SystemActionDefinition,
  resource: SystemActionPolicyResource,
  input: unknown,
  run: AgentRunRecord,
  config?:ServerConfig,
) {
  const resourceType = resource.resource_type ?? definition.owning_module;
  const resourceId = resolveDeclaredResourceId(resource, input, run);
  const hasActionGrant = resource.check_action_approval_grant
    ? await new ActionApprovalGrantService(getDbPool(databaseUrl),config).hasMatching({
        spaceId: run.space_id,
        agentId: run.agent_id,
        actionId: definition.id,
        runId: run.id,
        projectId: run.project_id,
        resourceKind: resourceType,
        resourceId,
      })
    : undefined;
  // Requesting a review is distinct from the activation grant consumed by
  // the proposal applier. Only the canonical owner-created goal chat qualifies.
  const goalSetupRequest = definition.id === "source.channel.propose_activation"
    && await (await import("../sources/index.js")).canRequestGoalSourceActivation(getDbPool(databaseUrl), run);
  const db = getDbPool(databaseUrl);
  const origin = (await effectiveRunTrigger(db, run)).origin;
  const egress = await sensitiveTaintEgressContext(db, run.space_id, run.id, definition);
  if (definition.id === "task.create_batch" && egress.sensitive_plugin_read_taint &&
    await canWriteGmailDerivedProjectContent(db, {
      space_id: run.space_id, run_id: run.id, effective_origin: origin, on_behalf_of_user_id: run.instructed_by_user_id ?? null,
    }, definition.id, {project_id: run.project_id}, input)) egress.outward_action = false;
  const decision = await enforce({ databaseUrl }, await loadActionRegistry(config), {
    action: definition.policy_action,
    force_record: true,
    actor_type: "agent",
    actor_id: run.agent_id,
    space_id: run.space_id,
    resource_space_id: run.space_id,
    resource_type: resourceType,
    resource_id: resourceId,
    run_id: run.id,
    context: {
      action_id: definition.id,
      // `runtime.execute`'s `ruleToolPermission` reads `tool_name`
      // specifically (agent.wait_for_results shares that policy_action with
      // the Run's own upstream execution gate); harmless for every other
      // declared action, whose policy_action never inspects this key.
      tool_name: definition.id,
      project_id: run.project_id,
      instructed_by_user_id: run.instructed_by_user_id,
      // Who wanted this. `ruleUnattendedProjectWrite` distinguishes a write a
      // person asked for in a conversation from the same call made by an
      // unattended wake-up. Do not omit this key. Every dispatch would read as
      // `manual` and the rule would never fire.
      trigger_origin: origin,
      // What a memory write is, resolved by the module that owns the answer
      // rather than taken from the call: `ruleUnattendedProjectWrite`'s one
      // exception is a persona write, and for a revision that fact lives on
      // the target row, not in the arguments.
      ...(await memoryPolicyContext(getDbPool(databaseUrl), definition.id, run.space_id, run.agent_id, input)),
      surface: "managed_run_system_action_gateway",
      ...egress,
      ...(hasActionGrant !== undefined ? { has_action_approval_grant: hasActionGrant } : {}),
      source_goal_setup_request: goalSetupRequest,
    },
    metadata_json: { surface: "managed_run_system_action_gateway", action_id: definition.id },
  });
  return {
    allowed: decision.status === "allow",
    policy_decision_record_id: decision.policy_decision_record_id ?? null,
    reason: decision.message ?? undefined,
    details: decision,
  };
}

export function resolveDeclaredResourceId(
  resource: SystemActionPolicyResource,
  input: unknown,
  run: Pick<AgentRunRecord, "id" | "project_id">,
): string {
  const fromInput = resource.resource_id_input_field
    ? (input as Record<string, unknown>)[resource.resource_id_input_field]
    : undefined;
  if (typeof fromInput === "string" && fromInput.length > 0) return fromInput;
  return resource.resource_id_fallback === "project_or_run" ? (run.project_id ?? run.id) : run.id;
}

function toolCallFailureResult(call: CanonicalToolCall, error: unknown): SystemActionDispatchResult {
  // A disabled retrieval domain and an unknown-retrieval-tool-call failure
  // both normalize through here. The gateway's own decision is
  // the single enforcement point, so a disabled domain is an ordinary
  // `system_action_policy_denied`, and no other retrieval-specific error
  // code is fabricated by name-matching — every action gets the same
  // fallback.
  const errorCode = (error as { code?: string }).code ?? "system_action_failed";
  return {
    modelResult: {
      ok: false,
      tool: call.name,
      error_code: errorCode,
      ...(error instanceof OperationError ? {http_status:error.httpStatus,retryable:error.retryable}:{}),
      error: error instanceof Error ? error.message : "Action failed",
      ...(error instanceof SystemActionGatewayError&&error.input_details?{metadata:error.input_details}:{}),
      ...(policyDecisionRecordId(error)
        ? { policy_decision_record_id: policyDecisionRecordId(error) }
        : {}),
    },
    summary: {
      tool_name: call.name,
      ok: false,
      error_code: errorCode,
      ...(policyDecisionRecordId(error)
        ? { policy_decision_record_id: policyDecisionRecordId(error) }
        : {}),
    },
  };
}


function policyDecisionRecordId(error: unknown): string | null {
  if (error instanceof SystemActionGatewayError) return error.policy_decision_record_id;
  if (!error || typeof error !== "object") return null;
  const value = (error as { policy_decision_record_id?: unknown }).policy_decision_record_id;
  return typeof value === "string" && value.length > 0 ? value : null;
}
