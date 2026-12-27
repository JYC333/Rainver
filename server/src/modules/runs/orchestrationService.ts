import { assertDomainRunDispatch, assertKnowledgeExtractionRunDispatch } from "./executionPolicyRuntime.js";
import type { RunExecutionAuthorization, RunExecutionCandidate } from "./executionAuthorization.js";
import { executionTaskId, taskMergeIdOf } from "./taskWorktreeContract.js";
import { hasPendingRoomPrompt, hostThreadDispatchInputs } from "../hosts/threadDispatchInputs.js";
import { ResumeCheckBusy } from "./resumeCheck.js";
import { RevokedResumeResourceError } from "../runtimeContext/resumedResources.js";
import { recordAfterCommitPhase } from "../systemActions/operations/timing.js";
import {admitExecutionWorkspaces,type ExecutionWorkspaceScopes} from '../projectFolders/workspaceAdmission.js';
import {checkpointWorkspaceRun} from "../hosts/workspaceCheckpoints.js";
import {ExecutionWorkspaceRefSchema} from "@rainver/protocol";
import { pendingAutomaticSummaryId } from "../agentGroups/autoHandoff.js";
import { readOnlyWorkspaceHostRefusal } from "./workspaceAccessPolicy.js";
import { isAbsolute, relative as relativePath, resolve, sep } from "node:path";
import type {
  InvocationDelivery,
  RunAdapterResultEnvelope,
  RunExecuteRequest,
  RunInputEnvelope,
  RunJobResult,
  RunMaterializationItemSummary,
  RuntimeSemanticEvent,
  ExecutionControlSnapshot,
  TurnContextRequest,
  LaunchWorkspace,
} from "@rainver/protocol";
import { RETRIEVAL_INTENT_MAX_CHARS } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { observingWaitOf } from "./observingWait.js";
import { appendRunInterimReply } from "./chatTurnFinalizer.js";
import { dispatchInstallation, executeRemoteHostCliAdapter, withTaskWorktree, type RemoteHostCliAdapterDeps } from "./remoteHostCliAdapter.js";
import { taskWorkspaceFor, type TaskBranchRecord, type TaskRunSettlerPort } from "./taskRunSettlement.js";
import { PgHostThreadEventRepository, createSerializedThreadEventSink } from "../hosts/threadEventRepository.js";
import { serializeCalls } from "../routeUtils/common.js";
import { AgentGroupRunLifecycleProjector } from "../agentGroups/lifecycleProjector.js";
import type { CliProcessRegistry } from "./localCliExecution.js";
import { PgRunRepository } from "./repository.js";
import { RunExecutionControl } from "./executionControl.js";
import { EXECUTION_CONTROLLER_LOST, SUBSCRIPTION_QUOTA_EXHAUSTED, TASK_DRY_RUN_UNSUPPORTED } from "./retryPolicy.js";
import { runAssignedTask } from "./runAssignedTask.js";
import { JobDeferredError } from "../jobs/handlerRegistry.js";
import { dispatchesToHostDaemon } from "./runRemoteness.js";
import type { VerificationTarget } from "./verification/types.js";
import { PgHostRepository } from "../hosts/repository.js";
import type {
  RunEventInput,
  RunRecord,
  AgentRunRecord,
  RunStepInput,
  RunStepRecord,
  RunTerminalUpdate,
  RunAttemptRecord,
  RunExecutionClaim,
} from "./repository.js";
import {
  EPHEMERAL_CLEANUP_KIND,
  prepareEphemeralDir,
  removeEphemeralDir,
  workingDirScopeForLevel,
} from "./ephemeralSandbox.js";
import type { RunSandboxManagerPort } from "../projectFolders/index.js";
import { locationAbsoluteRoot } from "../projectFolders/workspaceLocations.js";
import {
  getRuntimeAdapterSpec,
  isVendorCliAdapter,
  type RuntimeExecutorFamily,
} from "../runtimeAdapters/index.js";
import type { RunMaterializationService } from "./materializationService.js";
import {
  createProductionRuntimeContextInvocationGateway,
  WorkContextService,
  type RuntimeContextGatewayPort,
  type RuntimeContextInvocationGatewayPort,
} from "../runtimeContext/index.js";
import { loadActionRegistry } from "../policy/actionRegistry.js";
import { enforce, type EnforceResult } from "../policy/service.js";
import {
  ExecutionControlSnapshotRepository,
  type EffectiveRunContextBindings,
} from "../policy/executionControlSnapshots.js";
import { RuntimeContextPolicyRepository } from "../policy/runtimeContextPolicyRepository.js";
import { PgRouteDecisionRepository } from "../routing/repository.js";
import { RunApprovalRequiredError, RunPreparationError } from "./orchestrationErrors.js";
import { resolveSandboxLevelForRuntime } from "./runRepositoryHelpers.js";
import { contractWorkspaceAccess } from "./contractSnapshot.js";
import { authorizeCredentialSpend, CredentialSpendDeniedError } from "../policy/credentialSpend.js";
import {
  adapterFailureEnvelope,
  canonicalRunOutput,
  declaredStructuredSchema,
  semanticFailureErrorJson,
  semanticRunFailure,
  errorMessage,
  inputWithPreparedRuntime,
  isHardTerminalRunStatus,
  isTerminalRunStatus,
  materializationEventStatus,
  outputJsonWithVerification,
  protocolRunStatus,
  recordValue,
  summarizeOutput,
  terminalStatusFromAdapter,
  toRunPreparationError,
} from "./orchestrationResults.js";
import { explicitRunTimeLimit, invokeWithinTimeLimit } from "./runTimeLimit.js";
import type {
  VerificationEnginePort,
  VerificationResultRecord,
} from "./verification/index.js";
import { assembleRunInputEnvelope } from "./runInputEnvelope.js";
import { interruptedUsage, usageCheckpointSink } from "./interruptedUsage.js";
import { interruptedSession, sessionCheckpointSink } from "./sessionCheckpoint.js";
import type { InterruptionReason } from "./runInterruption.js";
import { withCliUsageDiagnostics } from "./cliUsageDiagnostics.js";
import {
  createRunInvocationAttemptLifecycle,
  type RunInvocationAttemptLifecycle,
} from "./runtimeContextAttempts.js";
import { readerQuestionOf } from "./readerQuestionContract.js";
import { publishChatTextDelta } from "../streaming/conversationDeltaBus.js";
import {
  RunExchangeManager,
  type RunExchangeHandle,
  type RunExchangePort,
} from "./runExchange.js";
import {
  recordUsageObservation,
} from "../usage/service.js";
import type { UsageObservation } from "../usage/types.js";
import { mergeRunQuota, refreshHostUsage } from "../hosts/usageService.js";
import { RUNTIME_ACCOUNT_VERIFICATION_REQUIRED } from "../runtimeAdapters/acpFailure.js";
import { redactEvidenceText } from "./evidenceRedaction.js";
import { resolveExecutionHost } from "./executionHostResolution.js";
import { finalizedForPostRun } from "./finalizationOutcome.js";
import { BOUNDED_HISTORY_TOOLS } from "../sessions/conversationHistoryTools.js";

export interface RunExecutionRepositoryPort {
  readOnlyHostCapabilities?(run:RunRecord):Promise<unknown>;
  getRun(spaceId: string, runId: string): Promise<RunRecord | null>;
  getLatestRunAttempt?(spaceId: string, runId: string): Promise<RunAttemptRecord | null>;
  resolveRunActorId(
    run: Pick<RunRecord, "space_id" | "instructed_by_user_id">,
    commandSource: string,
  ): Promise<string>;
  markRunRunning(input: {
    run_id: string;
    space_id: string;
    started_at: string;
    required_sandbox_level?: string | null;
  }): Promise<(AgentRunRecord & { attempt_number?: number }) | null>;
  /** The structured claim executeRun dispatches on; markRunRunning is its nullable form. */
  claimRunExecution(input: {
    run_id: string;
    space_id: string;
    started_at: string;
    pendingRoomPrompt?: boolean;
    required_sandbox_level?: string | null;
  }): Promise<RunExecutionClaim>;
  checkRunExecutionAuthorization?(run: RunExecutionCandidate): Promise<RunExecutionAuthorization>;
  checkRunDispatchContract(run: Pick<RunRecord, "space_id" | "id" | "root_run_id" | "contract_snapshot_json">): Promise<{
    allowed: boolean;
    error_code?: string;
    error_message?: string;
  }>;
  bindRunToWorkContext(input: {
    run_id: string;
    space_id: string;
    project_id: string | null;
    project_folder_id: string | null;
    agent_id: string;
    runtime_profile_id: string | null;
  }): Promise<AgentRunRecord | null>;
  updateRunSandboxLevel(input: {
    run_id: string;
    space_id: string;
    required_sandbox_level: string;
  }): Promise<void>;
  markRunTerminal(input: RunTerminalUpdate): Promise<RunRecord | null>;
  publishRunTerminal(input: RunTerminalUpdate): Promise<RunRecord | null>;
  markRunCancelling?(input: {
    run_id: string;
    space_id: string;
    requested_at: string;
    reason?: string | null;
    requested_by_user_id?: string | null;
  }): Promise<RunRecord | null>;
  appendRunEvent(input: RunEventInput): Promise<unknown>;
  /** Optional: only a Host-thread Run that parks mid-turn needs it. */
  /** Returns a Run woken for a person's message to its wait (`agentGroups/observingWait.ts`). */
  parkObservingRunAgain?(run: RunRecord, input: { answered: boolean; paused_at: string }): Promise<"waiting" | null>;
  recordParkedHostThreadSession?(input: {
    run_id: string;
    space_id: string;
    vendor_session_id: string;
    /** The nonce of the launch that reported it, as the adapter's result names it. */
    launch_id?: string | null;
    /** Set when the attempt was interrupted (`runInterruption.ts`): the Run is still running, not parked. */
    interrupted?: { reason: InterruptionReason; context_window: { used: number; size: number } | null } | null;
  }): Promise<void>;
  /**
   * The Run's own event history. Optional because only the terminal-status
   * degradation check reads it back; a port that omits it simply reports no
   * governed-tool evidence.
   */
  listRunEvents?(spaceId: string, runId: string): Promise<readonly {
    event_type: string;
    status: string;
    error_code: string | null;
    attempt_number: number | null;
    metadata_json: unknown;
  }[]>;
  createRunStep(input: RunStepInput): Promise<RunStepRecord>;
  updateRunStepStatus(input: {
    step_id: string;
    run_id: string;
    space_id: string;
    status: "succeeded" | "failed" | "skipped" | "cancelled" | "waiting_for_dependency";
    ended_at: string;
    output_summary?: string | null;
    error_type?: string | null;
    error_message?: string | null;
  }): Promise<boolean>;
  tryAcquireExecutionLock(input: {
    run_id: string;
    worker_id: string;
    job_id?: string | null;
  }): Promise<boolean>;
  releaseExecutionLock(runId: string, workerId?: string): Promise<void>;
  markRunWaitingForReview(input: {
    run_id: string;
    space_id: string;
    approval_code: string;
    message: string;
    risk_level: RunApprovalRequiredError["riskLevel"];
    paused_at: string;
  }): Promise<RunRecord | null>;
}

interface RunExecutionAdapterDeps {
  materializer?: RunMaterializationService;
  runtimeContextGateway?: RuntimeContextInvocationGatewayPort
    & Partial<Pick<RuntimeContextGatewayPort, "ingestRuntimeEvent" | "recordRuntimeEventGap">>;
  ensureWorkContextSetup?: (
    identity: { spaceId: string; userId: string },
    scopeId: string,
    invocation: { agentId: string; runtimeProfileId: string | null },
  ) => Promise<Record<string, unknown>>;
  workspaceManager?: RunSandboxManagerPort;
  codePatchCollector?: RunCodePatchCollectorPort;
  verificationEngine?: VerificationEnginePort;
  /** Ends a host Task Run on its Task branch after verification (ADR 0016 §11). */
  taskRunSettler?: TaskRunSettlerPort;
  policyEnforcer?: RunPolicyEnforcer;
  executionControlSnapshotWriter?: (
    run: RunRecord,
    inputs: {
      runtimeInstallation: string | null;
      policyDecisionRecordIds: string[];
    },
    effectiveBindings?: EffectiveRunContextBindings,
  ) => Promise<ExecutionControlSnapshot>;
  workContextResolver?: (
    run: RunRecord,
    requiredSetupRef?: { type: "work_context_setup"; id: string; version: string } | null,
  ) => Promise<EffectiveRunContextBindings>;
  delegationProjector?: RunDelegationLifecycleProjectorPort;
  /**
   * Shared active-execution registry. ACP execution registers the callbacks
   * that stop an in-flight runtime process, and `cancelRun` terminates it
   * through them. Must be the same instance across HTTP routes and the job
   * worker.
   */
  processRegistry?: CliProcessRegistry;
  routeResolver?: RunRouteResolverPort;
  runExchange?: RunExchangePort;
  /**
   * Resolves a Run's execution site for `HostExecutionPort` selection.
   * `workspaceLocationId` is authoritative when present (every Run dispatched
   * through the merged endpoint carries one); `projectFolderId` is the
   * fallback for a Run that has no concrete Location, resolved via that
   * Folder's single active Location.
   */
  hostKindResolver?: (input: { executionHostId: string | null; workspaceLocationId: string | null; projectFolderId: string | null; spaceId: string }) => Promise<{ hostKind: HostKind; hostId: string; workspaceLocationId: string | null }>;
  /**
   * The instance's own execution host, for a CLI run with nothing bound.
   * Injected rather than always looked up so orchestration stays testable
   * without a database — the production default is the seeded `hosts` row.
   */
  builtinHostResolver?: () => Promise<string>;
  /** Seams for the host-daemon CLI adapter. */
  hostCli?: RemoteHostCliAdapterDeps;
  usageRecorder?: (observation: UsageObservation) => Promise<void>;
}

interface RunRouteResolverPort {
  routeRun(run: AgentRunRecord): Promise<AgentRunRecord>;
}

export interface RunDelegationLifecycleProjectorPort {
  markDelegatedRunRunning(run: RunRecord): Promise<void>;
  markDelegatedRunTerminal(run: RunRecord): Promise<void>;
  reconcileWaitingRun?(run: RunRecord): Promise<void>;
  queueDelegatedChildren?(run: RunRecord): Promise<void>;
}

export type RunPolicyEnforcer = (
  request: Parameters<typeof enforce>[2],
) => Promise<EnforceResult>;

interface RunCodePatchCollectorPort {
  collect(input: {
    run: RunRecord;
    worktreePath: string | null;
    baseCommitSha: string | null;
    proposalStatus?: "pending" | "staged";
  }): Promise<{ item: RunMaterializationItemSummary; errors: string[] } | null>;
}

export type HostKind = "server" | "remote";

/**
 * The run-file-lifecycle seam a Run's execution is bound to (ADR 0016):
 * prepare/cleanup the workspace, run exchange, and
 * code-patch collection — selected once per run from its Location's Host
 * kind (`resolveExecutionPort`, below). `ServerHostExecutionAdapter` wraps
 * the server sandbox, exchange, and code-patch pieces.
 * `HostDaemonExecutionAdapter` does not prepare a server directory; the
 * daemon owns the working directory. The CLI process executor
 * (`CliCommandExecutor`) and artifact materialization remain outside this
 * seam because both host adapters share those higher-level services.
 */
export interface HostExecutionPort {
  readonly hostKind: HostKind;
  /** Set on a daemon port — which daemon connection to dispatch to. */
  readonly hostId?: string;
  /** Set on a daemon port — which WorkspaceLocation this Run executes in. */
  readonly workspaceLocationId?: string | null;
  readonly workspaceRelativePath?: string | null;
  readonly workspace?: LaunchWorkspace;
  readonly workspaceAccess?: Array<{ workspace_location_id: string; access_mode: "read" | "write"; workspace_relative_path?: string }>;
  readonly workspaceMounts?: Array<{ workspace_location_id: string; access_mode: "read" | "write"; path: string }>;
  readonly workspaceManager?: RunSandboxManagerPort;
  readonly codePatchCollector?: RunCodePatchCollectorPort;
  readonly runExchange: RunExchangePort;
}

export class ServerHostExecutionAdapter implements HostExecutionPort {
  readonly hostKind: HostKind = "server";
  constructor(
    readonly workspaceManager: RunSandboxManagerPort | undefined,
    readonly codePatchCollector: RunCodePatchCollectorPort | undefined,
    readonly runExchange: RunExchangePort,
    readonly workspaceMounts: Array<{ workspace_location_id: string; access_mode: "read" | "write"; path: string }> = [],
  ) {}
}

/**
 * A daemon Run does not use this server's workspace manager, code-patch
 * collector, or run exchange. Those fields stay unset, and the local
 * filesystem branches in `prepareRuntimeContext` do not run. `runExchange`
 * still has to satisfy `HostExecutionPort`; these methods throw. Do not let
 * them touch a server path.
 */
export class HostDaemonExecutionAdapter implements HostExecutionPort {
  readonly workspaceManager = undefined;
  readonly codePatchCollector = undefined;
  readonly runExchange: RunExchangePort = {
    prepare: () => { throw new Error("HostDaemonExecutionAdapter: Run Exchange has no meaning for a run the daemon owns the directory of."); },
    collect: () => { throw new Error("HostDaemonExecutionAdapter: Run Exchange has no meaning for a run the daemon owns the directory of."); },
    cleanup: () => { throw new Error("HostDaemonExecutionAdapter: Run Exchange has no meaning for a run the daemon owns the directory of."); },
  };
  constructor(
    /**
     * Which machine. The built-in host is `server` and a paired one is
     * `remote`. It decides whether a server-brokered credential is in play,
     * and what the Run read model calls remote. It does not decide how the
     * run executes: every CLI run is a daemon run.
     */
    readonly hostKind: HostKind,
    readonly hostId: string,
    readonly workspaceLocationId: string | null,
    /**
     * Where a built-in-host Location sits under the instance workspace root.
     * A paired host resolves a Location from its own registration and never
     * gets this; the built-in host has no registration step and its Locations
     * were created by the control plane, under a root both containers mount.
     */
    readonly workspaceRelativePath: string | null = null,
    readonly workspace?: LaunchWorkspace,
    readonly workspaceAccess: Array<{ workspace_location_id: string; access_mode: "read" | "write" }> = [],
  ) {}
}

export interface RunExecutionInput extends RunExecuteRequest {
  run_input?: RunInputEnvelope;
  prompt?: string | null;
  /**
   * The turn's retrieval query, when the caller has one that is not its prompt.
   * Internal batch runs send a whole rendered instruction as `prompt` (Source
   * screening renders sixteen items into it) while the meaningful query is the
   * rule's goal, so they pass it here instead of leaving retrieval to guess
   * from a truncated instruction.
   */
  retrieval_intent?: string | null;
  system_prompt?: string | null;
  model?: string | null;
  max_tokens?: number | null;
  context_text?: string | null;
  sandbox_cwd?: string | null;
  adapter_config?: Record<string, unknown>;
  risk_level?: string | null;
  /** An explicit time limit for this dispatch; there is no default (`runTimeLimit.ts`). */
  timeout_ms?: number | null;
  /** Aborted when an explicit time limit is reached, before the runtime is stopped. */
  deadline_signal?: AbortSignal;
  /** Aborted when the Run is stopped, including before its process exists. */
  cancel_signal?: AbortSignal;
  runtime_event_sink?: (event: RuntimeSemanticEvent) => Promise<void> | void;
  /** The Run attempt this execution is; events it produces are tagged with it. */
  run_attempt_number?: number | null;
  text_delta_sink?: (delta: string) => void;
  invocation_delivery?: InvocationDelivery;
  invocation_attempts?: RunInvocationAttemptLifecycle;
  workspace_reply_sink?:(finish:(gate:{allowed:boolean;reason?:string;deadline_signal?:AbortSignal})=>Promise<RunAdapterResultEnvelope>,release?:()=>void)=>void;
  /** Canonical server-resolved attachment mounts for a server Host launch. */
  workspace_mounts?: Array<{ workspace_location_id: string; access_mode: "read" | "write"; path: string }>;
  workspace_scopes?: ExecutionWorkspaceScopes;
  /** Set by `executeRun` from `preparedRuntime.execution_port`. `invokeAdapterUnbounded` reads it to send a `local_cli` run to `executeRemoteHostCliAdapter`. Do not add a server-process CLI executor for that run. */
  execution_port?: HostExecutionPort | null;
}

type RuntimeAdapterExecutor = (
  config: ServerConfig,
  run: RunRecord,
  input: RunExecutionInput,
  deps: RunExecutionAdapterDeps,
) => Promise<RunAdapterResultEnvelope>;

const RUNTIME_EXECUTORS: Readonly<Record<RuntimeExecutorFamily, RuntimeAdapterExecutor>> = {
  // Unreachable, and fail-closed on purpose. Every `local_cli` run is handed
  // to a host daemon by `invokeAdapterUnbounded` before the registry is
  // consulted; arriving here means no execution port was resolved. The
  // server has no vendor CLI to fall back to. Spawning something here would
  // be the second dispatch path B62 forbids.
  local_cli: (_config, run) =>
    Promise.resolve(
      adapterFailureEnvelope(
        run,
        "execution_host_unavailable",
        `Runtime adapter '${run.runtime_key ?? "unknown"}' executes on an execution host, and this run resolved none.`,
      ),
    ),
  native: (_config, run) =>
    Promise.resolve(
      adapterFailureEnvelope(
        run,
        "runtime_adapter_not_implemented",
        `Runtime adapter '${run.runtime_key ?? "unknown"}' is not executable in server runs.`,
      ),
    ),
  custom: (_config, run) =>
    Promise.resolve(
      adapterFailureEnvelope(
        run,
        "runtime_adapter_not_implemented",
        `Runtime adapter '${run.runtime_key ?? "unknown"}' is not executable in server runs.`,
      ),
    ),
};

/**
 * Where this run's verifiers ask their questions.
 *
 * Only a run the daemon owns the directory of has one: an in-process run has
 * no workspace on any host to run a command in, and a verifier that needs one
 * says so rather than being handed a path that means nothing.
 */
/**
 * The workspace a verifier runs in, with the built-in host's path folded in.
 *
 * The same merge a launch needs. The daemon on the built-in host never ran
 * `workspace add`, so a Location id alone resolves to nothing there. A
 * snapshot workspace names the Location without a path. Do not take it as-is.
 * Every verification on that host would come back "no local path registered"
 * and the Run would fail its acceptance checks.
 */
function workspaceForVerification(port: HostExecutionPort): LaunchWorkspace | null {
  const relative = port.workspaceRelativePath ?? null;
  if (port.workspace?.kind === "location") {
    return port.workspace.workspace_relative_path || !relative
      ? port.workspace
      : { ...port.workspace, workspace_relative_path: relative };
  }
  if (port.workspace) return port.workspace;
  if (!port.workspaceLocationId || !relative) return null;
  return {
    kind: "location",
    workspace_location_id: port.workspaceLocationId,
    workspace_relative_path: relative,
  };
}

export { verificationTarget as verificationTargetForTest };

function verificationTarget(
  port: HostExecutionPort | null | undefined,
  run?: Pick<RunRecord, "runtime_key" | "model_override_json" | "runtime_profile_snapshot_json" | "contract_snapshot_json">
    & Partial<Pick<RunRecord, "run_type" | "required_sandbox_level">> & {execution_workspace?:import("@rainver/protocol").ExecutionWorkspaceRef;execution_workspace_access?:import("@rainver/protocol").HostLaunchWorkspaceAccess[]},
): VerificationTarget | null {
  if (!port?.hostId) return null;
  // An execution Task Run's change is in its Task's worktree, which the daemon
  // keeps until the Run is settled; naming it lets the daemon ask the question
  // there (`withTaskWorktree`).
  const workspace = withTaskWorktree(workspaceForVerification(port) ?? undefined, port.workspaceLocationId ?? null, run ?? {});
  return {
    host_id: port.hostId,
    ...(run?.execution_workspace_access?{workspace_access:run.execution_workspace_access}:{}),
    workspace_location_id: port.workspaceLocationId ?? null,
    ...(run?.runtime_key ? {
      runtime_tree_key: run.runtime_key,
      installation: dispatchInstallation(run),
    } : {}),
    // The same resolution the launch gets: a verifier asks its questions in
    // the Run's own workspace, and on the built-in host that is a directory
    // the daemon has no registration for.
    ...(workspace ? { workspace } : {}),
  };
}

interface PreparedRuntimeContext {
  prompt: string | null;
  sandbox_cwd: string | null;
  context_cwd: string | null;
  context_text: string | null;
  adapter_config: Record<string, unknown>;
  risk_level: string | null;
  cleanup: {
    cleanup_kind: string;
    sandbox_cwd: string | null;
    project_folder_root: string | null;
  } | null;
  sandbox_kind: string | null;
  base_commit_sha: string | null;
  run_input: RunInputEnvelope;
  exchange: RunExchangeHandle | null;
  invocation_delivery: InvocationDelivery | null;
  invocation_attempts: RunInvocationAttemptLifecycle | null;
  /** Resolved once per run by `resolveExecutionPort`; null until then. */
  execution_port: HostExecutionPort | null;
}

interface ResolvedRuntimePolicy {
  runtime_key: string | null;
  adapter_config: Record<string, unknown>;
  risk_level: string | null;
  required_sandbox_level: string | null;
  policy_decision_record_ids: string[];
}

export class RunOrchestrationService {
  private readonly delegationProjector: RunDelegationLifecycleProjectorPort | null;
  private readonly routeResolver: RunRouteResolverPort | null;
  private readonly runExchange: RunExchangePort;
  private readonly usageRecorder: ((observation: UsageObservation) => Promise<void>) | null;
  private readonly executionControlSnapshotWriter:
    NonNullable<RunExecutionAdapterDeps["executionControlSnapshotWriter"]> | null;
  private readonly workContextResolver:
    NonNullable<RunExecutionAdapterDeps["workContextResolver"]> | null;
  private readonly runtimeContextGateway: (RuntimeContextInvocationGatewayPort
    & Partial<Pick<RuntimeContextGatewayPort, "ingestRuntimeEvent" | "recordRuntimeEventGap">>) | null;
  private readonly ensureWorkContextSetup:
    NonNullable<RunExecutionAdapterDeps["ensureWorkContextSetup"]> | null;
  private readonly serverExecutionPort: ServerHostExecutionAdapter;
  private builtinHostIdPromise: Promise<string> | null = null;
  private readonly builtinHostResolver: (() => Promise<string>) | null;
  private readonly hostKindResolver: ((input: { executionHostId: string | null; workspaceLocationId: string | null; projectFolderId: string | null; spaceId: string }) => Promise<{ hostKind: HostKind; hostId: string; workspaceLocationId: string | null }>) | null;
  private readonly executionControl: RunExecutionControl;

  constructor(
    private readonly config: ServerConfig,
    private readonly repository: RunExecutionRepositoryPort | PgRunRepository,
    private readonly adapters: RunExecutionAdapterDeps = {},
  ) {
    this.delegationProjector =
      adapters.delegationProjector
      ?? (repository instanceof PgRunRepository
        ? AgentGroupRunLifecycleProjector.fromConfig(config)
        : null);
    this.routeResolver = adapters.routeResolver
      ?? (repository instanceof PgRunRepository && config.databaseUrl
        ? new PgRouteDecisionRepository(getDbPool(config.databaseUrl))
        : null);
    this.runExchange = adapters.runExchange ?? new RunExchangeManager(config.sandboxRoot);
    this.serverExecutionPort = new ServerHostExecutionAdapter(
      adapters.workspaceManager,
      adapters.codePatchCollector,
      this.runExchange,
    );
    this.builtinHostResolver = adapters.builtinHostResolver ?? null;
    this.hostKindResolver = adapters.hostKindResolver
      ?? (repository instanceof PgRunRepository && config.databaseUrl
        ? (input) => resolveExecutionHost(getDbPool(config.databaseUrl!), input)
        : null);
    this.executionControl = new RunExecutionControl(repository, async run => {
      const profile = recordValue(run.runtime_profile_snapshot_json);
      const pinnedHost = stringConfigValue(profile.execution_host_id);
      const resolved = await this.hostKindResolver?.({
        executionHostId: pinnedHost,
        workspaceLocationId: run.workspace_location_id ?? null,
        projectFolderId: run.project_folder_id,
        spaceId: run.space_id,
      });
      return resolved?.hostId || pinnedHost || await this.builtinHostId();
    }, adapters.processRegistry, adapters.hostCli?.connectionRegistry);
    this.usageRecorder = adapters.usageRecorder
      ?? (repository instanceof PgRunRepository && config.databaseUrl
        ? (observation) => recordUsageObservation(config, observation)
        : null);
    const databaseUrl = config.databaseUrl;
    this.runtimeContextGateway = adapters.runtimeContextGateway
      ?? (repository instanceof PgRunRepository && databaseUrl
        ? createProductionRuntimeContextInvocationGateway(getDbPool(databaseUrl), config)
        : null);
    this.ensureWorkContextSetup = adapters.ensureWorkContextSetup
      ?? (repository instanceof PgRunRepository && databaseUrl
        ? (identity, scopeId, invocation) => new WorkContextService(getDbPool(databaseUrl))
            .ensureForInvocation(identity, scopeId, invocation)
        : null);
    this.workContextResolver = adapters.workContextResolver
      ?? (repository instanceof PgRunRepository && databaseUrl
        ? (run, requiredSetupRef) => new ExecutionControlSnapshotRepository(getDbPool(databaseUrl))
            .resolveEffectiveBindingsForRun(run, requiredSetupRef)
        : null);
    this.executionControlSnapshotWriter = adapters.executionControlSnapshotWriter
      ?? (repository instanceof PgRunRepository && databaseUrl
          ? async (run, inputs, effectiveBindings) => {
            const pool = getDbPool(databaseUrl);
            const snapshots = new ExecutionControlSnapshotRepository(pool);
            const effective = effectiveBindings ?? await snapshots.resolveEffectiveBindingsForRun(run);
            const resolved = await new RuntimeContextPolicyRepository(pool).resolveForExecution({
              spaceId: run.space_id,
              projectId: effective.projectId,
              projectFolderId: effective.projectFolderId,
              agentId: effective.agentId,
              userId: run.instructed_by_user_id ?? run.owner_user_id ?? null,
            });
            return snapshots.createForRun(run, resolved, inputs, effective);
          }
        : null);
  }

  async executeRun(input: RunExecutionInput): Promise<RunJobResult> {
    const startedAt = new Date().toISOString();
    const run = await this.repository.getRun(input.space_id, input.run_id);
    if (!run) {
      return {
        run_id: input.run_id,
        status: "unknown",
        error_code: "run_not_found",
        error: "Run not found in this space.",
      };
    }
    if (run.run_role === "coordinator") {
      return {
        run_id: run.id,
        status: protocolRunStatus(run.status),
        skipped: true,
        skip_reason: "coordinator_run_not_executable",
      };
    }
    if (run.execution_kind !== "agent") {
      return {
        run_id: run.id,
        status: protocolRunStatus(run.status),
        skipped: true,
        skip_reason: "provider_task_runs_are_completed_by_provider_invocation",
      };
    }
    if (isTerminalRunStatus(run.status)) {
      await this.markDelegatedRunTerminal(run);
      return {
        run_id: run.id,
        status: run.status,
        skipped: true,
        skip_reason: "run_already_terminal",
      };
    }
    if (run.status === "queued" && recordValue(run.output_json).waiting_for_quota) {
      return { run_id: run.id, status: "queued", skipped: true, skip_reason: "run_waiting_for_quota" };
    }
    if (run.status === "waiting_for_dependency") {
      return {
        run_id: run.id,
        status: "waiting_for_dependency",
        skipped: true,
        skip_reason: "run_waiting_for_dependency",
      };
    }

    const locked = await this.repository.tryAcquireExecutionLock({
      run_id: run.id,
      worker_id: input.worker_id,
      job_id: input.job_id ?? null,
    });
    if (!locked) {
      // Duplicate execution returns the error result without writing run
      // evidence (event_type has a closed CHECK constraint).
      return {
        run_id: run.id,
        status: protocolRunStatus(run.status),
        skipped: true,
        skip_reason: "duplicate_execution",
        error_code: "duplicate_execution",
        error: "Run is already being executed by another worker.",
      };
    }

    let executionLockHeld = true;
    let workspaceReplyClose:(()=>void)|undefined;
    let step: RunStepRecord | null = null;
    let preparedRuntime: PreparedRuntimeContext | null = null;
    let dependencyWaited = false;
    let interruptedAttemptNumber: number | null = null;
    let receiptStatus: "unknown" | "recorded" | "partial" | undefined;
    const releaseExecutionAuthority = async (): Promise<void> => {
      await this.cleanupRuntimeContext(preparedRuntime, run);
      if (!executionLockHeld) return;
      await this.repository.releaseExecutionLock(run.id, input.worker_id);
      executionLockHeld = false;
    };
    // An Agent Run whose execution authorization no longer holds ends failed
    // before dispatch: at the first check, and when the final recheck under
    // claimRunExecution's locks refuses a Run still queued (ADR 0033 §6).
    const rejectBeforeDispatch = async (
      authorization: { error_code?: string; error_message?: string },
      skipReason = "execution_authorization_revoked",
    ): Promise<RunJobResult> => {
      const rejected = await this.repository.publishRunTerminal({
        run_id: run.id,
        space_id: run.space_id,
        status: "failed",
        output_text: "",
        output_json: canonicalRunOutput({
          success: false,
          outputText: "",
          outputJson: {
            error_code:
              authorization.error_code
              ?? "run_execution_authorization_revoked",
          },
        }),
        error_json: {
          error_code:
            authorization.error_code
            ?? "run_execution_authorization_revoked",
          error_text:
            authorization.error_message
            ?? "Run execution authorization is no longer active.",
        },
        exit_code: 1,
        completed_at: startedAt,
      });
      // A failure cannot be published over a cancellation that arrived
      // first; the execution owner publishes that cancellation instead.
      const cancelled = rejected ? null : await this.publishPendingCancellation(run, startedAt);
      if (cancelled) executionLockHeld = false;
      await releaseExecutionAuthority();
      if (cancelled) {
        return { run_id: run.id, status: "cancelled", error_code: "run_cancelled" };
      }
      return {
        run_id: run.id,
        status: protocolRunStatus(rejected?.status ?? "failed"),
        skipped: true,
        skip_reason: skipReason,
        error_code:
          authorization.error_code
          ?? "run_execution_authorization_revoked",
        error:
          authorization.error_message
          ?? "Run execution authorization is no longer active.",
      };
    };
    try {
      if (run.status === "running" || run.status === "cancelling") {
        // Taking this lock means the old worker's lease was reclaimed. Its ACP
        // controller cannot be resumed by replaying preparation on a running Run.
        const stopped = await this.executionControl.stop(run, true);
        if (!stopped.confirmed_exit) throw new JobDeferredError("Waiting for the interrupted Run attempt to confirm exit", 30_000);
        interruptedAttemptNumber = stopped.attempt_number;
        if (run.runtime_key === "claude_code" && this.config.databaseUrl && interruptedAttemptNumber !== null && this.usageRecorder) {
          receiptStatus = "unknown";
          try {
            const receipt = await interruptedUsage(getDbPool(this.config.databaseUrl), {
              spaceId: run.space_id, runId: run.id, number: interruptedAttemptNumber,
            });
            if (receipt === "recorded") receiptStatus = "recorded";
            else if (receipt) {
              await this.recordLocalCliUsage(run, receipt.result, receipt.id, interruptedAttemptNumber);
              receiptStatus = "partial";
            }
          } catch { /* A failed measurement must not prevent stop settlement. */ }
        }
        if (run.status === "running" && run.host_task_thread_id && this.config.databaseUrl && interruptedAttemptNumber !== null) {
          // Only what the lost launch itself had saved says which session it was in; its result never arrives here.
          const session = await interruptedSession(getDbPool(this.config.databaseUrl), {
            spaceId: run.space_id, runId: run.id, number: interruptedAttemptNumber,
          }).catch(() => null);
          if (session) await this.recordInterruptedSessionBestEffort(run, EXECUTION_CONTROLLER_LOST, session);
        }
        throw new RunPreparationError(EXECUTION_CONTROLLER_LOST, "The previous worker lost this Run's execution controller; its Host attempt has stopped.");
      }
      if (run.mode === "dry_run" && run.run_type === "agent" && recordValue(recordValue(run.contract_snapshot_json).source).kind === "task") {
        return await rejectBeforeDispatch({
          error_code: TASK_DRY_RUN_UNSUPPORTED,
          error_message: "Task execution does not support dry runs.",
        }, TASK_DRY_RUN_UNSUPPORTED);
      }
      let effectiveBindings = this.workContextResolver
        ? await this.workContextResolver(run)
        : undefined;
      if (effectiveBindings && this.ensureWorkContextSetup) {
        const userId = run.instructed_by_user_id ?? run.owner_user_id;
        if (!userId) throw new RunPreparationError("work_context_user_required", "Managed Runtime Context requires an instructing user.");
        const ensuredSetup = await this.ensureWorkContextSetup(
          { spaceId: run.space_id, userId },
          effectiveBindings.workContextScopeId,
          {
            agentId: run.agent_id,
            runtimeProfileId:
              run.requested_runtime_profile_id
              ?? effectiveBindings.runtimeProfileId
              ?? run.runtime_profile_id
              ?? null,
          },
        );
        const ensuredSetupRef = workContextSetupRef(ensuredSetup);
        if (!ensuredSetupRef) {
          throw new RunPreparationError(
            "work_context_setup_invalid",
            "Managed Runtime Context setup did not return an immutable version reference.",
          );
        }
        effectiveBindings = this.workContextResolver
          ? await this.workContextResolver(run, ensuredSetupRef)
          : effectiveBindings;
      }
      const proposedContextBoundRun = applyEffectiveWorkContextBindings(run, effectiveBindings);
      const currentAuthorization =
        await this.repository.checkRunExecutionAuthorization?.(proposedContextBoundRun)
        ?? { allowed: true };
      if (!currentAuthorization.allowed) return await rejectBeforeDispatch(currentAuthorization);
      if (effectiveBindings?.workContextSetupRef && !effectiveBindings.agentId) {
        throw new RunPreparationError(
          "work_context_agent_required",
          "Work Context Setup requires an active Agent.",
        );
      }
      const persistedContextBoundRun = effectiveBindings?.workContextSetupRef
        ? await this.repository.bindRunToWorkContext({
            run_id: run.id,
            space_id: run.space_id,
            project_id: effectiveBindings.projectId,
            project_folder_id: effectiveBindings.projectFolderId,
            agent_id: effectiveBindings.agentId!,
            runtime_profile_id: effectiveBindings.runtimeProfileId,
          })
        : run;
      if (!persistedContextBoundRun) {
        throw new RunPreparationError(
          "work_context_binding_stale",
          "Work Context Setup could not be bound to the queued Run.",
        );
      }
      const contextBoundRun = applyEffectiveWorkContextBindings(
        persistedContextBoundRun,
        effectiveBindings,
      );
      const routed = this.routeResolver ? await this.routeResolver.routeRun(contextBoundRun) : contextBoundRun;
      // Routing persists only route-owned columns. Reapply the immutable Setup
      // bindings to the returned read model so policy, sandbox preparation, and
      // adapter execution all observe the same Project/Folder/Agent selection.
      const routedRun = applyEffectiveWorkContextBindings(routed, effectiveBindings);
      const profileSnapshot = recordValue(routedRun.runtime_profile_snapshot_json);
      const selectedProfileReady = routedRun.execution_kind === "agent"
        && Boolean(
          routedRun.agent_id
          && routedRun.agent_version_id
          && routedRun.runtime_profile_id
          && routedRun.runtime_key
          && profileSnapshot.runtime_key === routedRun.runtime_key
          && (profileSnapshot.backend_mode === "runtime_native"
            || (profileSnapshot.backend_mode === "model_provider"
              && stringConfigValue(profileSnapshot.model_provider_id)
              && stringConfigValue(profileSnapshot.model_name))),
        );
      const dispatchContract = selectedProfileReady
        ? await this.repository.checkRunDispatchContract(routedRun)
        : {
            allowed: false,
            error_code: "run_runtime_profile_snapshot_missing",
            error_message: "An Agent Run requires a selected Runtime Profile and a complete matching runtime snapshot before dispatch.",
          };
      if (!dispatchContract.allowed) {
        await this.cleanupRuntimeContext(preparedRuntime, run);
        let rejected = await this.repository.publishRunTerminal({
          run_id: run.id,
          space_id: run.space_id,
          status: "failed",
          output_text: "",
          output_json: canonicalRunOutput({
            success: false,
            outputText: "",
            outputJson: { error_code: dispatchContract.error_code ?? "run_contract_dispatch_denied" },
          }),
          error_json: {
            error_code: dispatchContract.error_code ?? "run_contract_dispatch_denied",
            error_text: dispatchContract.error_message ?? "Run contract rejected dispatch.",
          },
          exit_code: 1,
          completed_at: startedAt,
        });
        if (!rejected) rejected = await this.publishPendingCancellation(run, startedAt);
        if (rejected) executionLockHeld = false;
        const finalization = await this.finalizeTerminalRunBestEffort(
          rejected ?? { ...run, status: "failed", ended_at: startedAt },
        );
        const current = this.adapters.materializer
          ? await this.repository.getRun(run.space_id, run.id)
          : rejected;
        if (finalization && !finalizedForPostRun(finalization)) {
          return {
            run_id: run.id,
            status: protocolRunStatus(current?.status ?? "failed"),
            error_code: "finalization_failed",
            error:
              finalization.error_message ?? "Run finalization failed.",
          };
        }
        return {
          run_id: run.id,
          status: protocolRunStatus(current?.status ?? rejected?.status ?? "failed"),
          error_code: dispatchContract.error_code ?? "run_contract_dispatch_denied",
          error: dispatchContract.error_message ?? "Run contract rejected dispatch.",
        };
      }
      await assertDomainRunDispatch(this.config, run);
      await assertKnowledgeExtractionRunDispatch(this.config,run);
      await (await import('./closedAnswerRun.js')).assertClosedAnswerMayStart(this.config, run);
      // Workspace deferral is queued admission, before attempts or delegation
      // state advance. Never roll an already-started Run back to queued.
      const executionPort = await this.resolveExecutionPort(routedRun);
      const resolved = await this.enforceRuntimePolicy(routedRun, input, executionPort.hostKind);
      const workspaceScopes = this.config.databaseUrl && dispatchesToHostDaemon(resolved.runtime_key)
        ? await admitExecutionWorkspaces(getDbPool(this.config.databaseUrl), routedRun, executionPort, this.config, this.adapters.hostCli?.connectionRegistry)
        : undefined;
      const pendingRoomPrompt = hasPendingRoomPrompt(routedRun);
      const claim = await this.repository.claimRunExecution({
        ...(pendingRoomPrompt ? { pendingRoomPrompt } : {}),
        run_id: run.id,
        space_id: run.space_id,
        started_at: startedAt,
        required_sandbox_level: run.required_sandbox_level,
      });
      // The claim's locked recheck refused a still-queued Run: settle it from
      // that decision, as the first check does. Rechecking here, after the
      // locks, could see a permission restored meanwhile and leave the Run
      // queued behind a completed job (ADR 0033 §6).
      if (claim.outcome === "authorization_rejected") return await rejectBeforeDispatch(claim);
      if (claim.outcome !== "started") {
        // Stopped after this worker took the lock: the public cancel could not
        // publish under it, so the Run is `cancelling`, never ran, and only
        // its execution owner can end it.
        const cancelled = await this.publishPendingCancellation(run, startedAt);
        if (cancelled) {
          executionLockHeld = false;
          return { run_id: run.id, status: "cancelled", error_code: "run_cancelled" };
        }
        // Started elsewhere, ended, held for quota or no longer a participant:
        // nothing for this worker to settle.
        return {
          run_id: run.id,
          status: protocolRunStatus(claim.status ?? run.status),
          skipped: true,
          skip_reason: claim.reason === "waiting_for_quota" ? "run_waiting_for_quota" : "run_not_queued",
        };
      }
      const running = claim.run;
      const contextBoundRunning = applyEffectiveWorkContextBindings(running, effectiveBindings);
      await this.markDelegatedRunRunningBestEffort(contextBoundRunning);

      // Reuse the host and policy resolved during queued admission.
      const effectiveRun: AgentRunRecord = {
        ...contextBoundRunning,
        runtime_key: resolved.runtime_key,
        // Honor the policy-resolved sandbox level (e.g. ephemeral for a
        // no-workspace CLI run); the stored row level is the creation-time
        // default and is not re-derived under server authority.
        required_sandbox_level:
          resolved.required_sandbox_level ?? contextBoundRunning.required_sandbox_level,
      };
      const executionControlSnapshot = this.executionControlSnapshotWriter
        ? await this.executionControlSnapshotWriter(effectiveRun, {
            runtimeInstallation: isVendorCliAdapter(effectiveRun.runtime_key)
              ? stringConfigValue(resolved.adapter_config.runtime_installation)
              : null,
            policyDecisionRecordIds: resolved.policy_decision_record_ids,
          }, effectiveBindings)
        : null;
      // Persist the resolved level so the run read model / trace reflects what
      // actually executed (not the creation-time default).
      if (
        effectiveRun.required_sandbox_level &&
        effectiveRun.required_sandbox_level !== running.required_sandbox_level
      ) {
        await this.repository.updateRunSandboxLevel({
          run_id: effectiveRun.id,
          space_id: effectiveRun.space_id,
          required_sandbox_level: effectiveRun.required_sandbox_level,
        });
      }
      // A single stdout chunk from a CLI adapter can carry several JSONL
      // lines that each normalize to a RuntimeSemanticEvent (e.g. a tool_use
      // block immediately followed by its tool_result) — the caller fires
      // one un-awaited `runtime_event_sink` call per event
      // (`for (const event of eventStream.push(chunk)) void
      // runtime_event_sink?.(event)` in remoteHostCliAdapter.ts).
      // `appendRunEvent`'s `event_index` is a
      // fresh `COALESCE(MAX+1, 0)` read per INSERT, so two overlapping
      // un-awaited calls for the same run can read the same max and collide
      // on `uq_run_events_space_run_event_index`. `serializeCalls`
      // (routeUtils/common.ts) orders them. Do not append those events
      // concurrently.
      // No database-level lock is needed on top of it: run_events' uniqueness
      // is per-run, and tryAcquireExecutionLock already guarantees only one
      // process executes a given run, so this in-process chain is the whole
      // story.
      //
      // `appendRuntimeSemanticEvent` rethrows for "critical" event types.
      // `remoteHostCliAdapter.ts` calls this sink via `void`. This process
      // has no unhandledRejection handler, so Node's default is to crash.
      // Nothing reads a "critical" rethrow as a signal.
      // `serializeCalls` turns the `void`-path's crash-on-any-write-hiccup
      // behavior into a swallow too, uniformly — a deliberate call: one
      // run's transient write failure must not take the whole process
      // (and every other concurrently executing run) down with it, and
      // nothing that actually enforced anything is lost.
      // Events this dispatch produces carry its attempt, so a retry that
      // supersedes it does not inherit what it writes while unwinding.
      const runAttemptNumber = running.attempt_number ?? null;
      const serializedRuntimeEventSink = serializeCalls(
        (event: RuntimeSemanticEvent) => this.appendRuntimeSemanticEvent(effectiveRun, event, runAttemptNumber),
      );
      const effectiveInput: RunExecutionInput = {
        ...input,
        workspace_scopes: workspaceScopes,
        adapter_config: pendingRoomPrompt ? {
          ...resolved.adapter_config,
          remote_resume_session_id: hostThreadDispatchInputs(running).resume_session_id,
        } : resolved.adapter_config,
        risk_level: resolved.risk_level,
        ...(executionPort.workspaceMounts && executionPort.workspaceMounts.length > 0
          ? { workspace_mounts: executionPort.workspaceMounts }
          : {}),
        runtime_event_sink: serializedRuntimeEventSink,
        run_attempt_number: runAttemptNumber,
        ...(isChatTurnRun(effectiveRun) || readerQuestionOf(effectiveRun)
          ? { text_delta_sink: (delta: string) => publishChatTextDelta(effectiveRun.id, delta) }
          : {}),
      };

      // run_steps.actor_id is a non-null Actor FK; worker ids carry transport
      // identity only and go to metadata. Event/step types must stay within
      // the database CHECK constraint lists (ck_run_events_event_type,
      // ck_run_steps_step_type).
      const actorId = await this.repository.resolveRunActorId(
        effectiveRun,
        input.command_source,
      );
      step = await this.createRunStepBestEffort({
        run_id: effectiveRun.id,
        space_id: effectiveRun.space_id,
        actor_id: actorId,
        step_type: "adapter_started",
        status: "running",
        title: "Runtime adapter execution",
        project_folder_id: effectiveRun.project_folder_id,
        session_id: effectiveRun.session_id,
        started_at: startedAt,
        metadata_json: {
          runtime_key: effectiveRun.runtime_key,
          execution_control_snapshot_id: executionControlSnapshot?.id ?? null,
          command_source: input.command_source,
          worker_id: input.worker_id,
        },
      });
      await this.appendRunEventBestEffort({
        run_id: effectiveRun.id,
        space_id: effectiveRun.space_id,
        event_type: "adapter_invoked",
        status: "running",
        step_id: step?.id ?? null,
        actor_id: actorId,
        summary: "Runtime adapter started.",
        project_folder_id: effectiveRun.project_folder_id,
        metadata_json: {
          runtime_key: effectiveRun.runtime_key,
          execution_control_snapshot_id: executionControlSnapshot?.id ?? null,
          command_source: input.command_source,
          worker_id: input.worker_id,
        },
      });

      await assertDomainRunDispatch(this.config, effectiveRun);
      await assertKnowledgeExtractionRunDispatch(this.config,effectiveRun);
      await (await import('./closedAnswerRun.js')).assertClosedAnswerMayStart(this.config, effectiveRun);
      preparedRuntime = await this.prepareRuntimeContext(
        effectiveRun,
        effectiveInput,
        executionControlSnapshot,
        executionPort,
        effectiveBindings,
      );
      // A stop that arrived while the Run was being prepared reached no
      // process (the adapter registers one only when it dispatches) and could
      // not publish under this lock. Dispatching now would run the whole turn
      // and only then report it cancelled.
      const cancelledBeforeDispatch = await this.publishPendingCancellation(effectiveRun, startedAt);
      if (cancelledBeforeDispatch) {
        executionLockHeld = false;
        if (preparedRuntime.invocation_delivery && preparedRuntime.invocation_attempts) {
          await preparedRuntime.invocation_attempts.acknowledge(
            preparedRuntime.invocation_delivery,
            adapterFailureEnvelope(effectiveRun, "run_cancelled", "The Run was cancelled before it was dispatched."),
          );
          await preparedRuntime.invocation_attempts.finalize(preparedRuntime.invocation_delivery, "run_cancelled");
        }
        if (step) await this.updateRunStepStatusBestEffort({
          step_id: step.id,
          run_id: effectiveRun.id,
          space_id: effectiveRun.space_id,
          status: "cancelled",
          ended_at: new Date().toISOString(),
          error_type: "run_cancelled",
          error_message: "The Run was cancelled before it was dispatched.",
        });
        return { run_id: effectiveRun.id, status: "cancelled", error_code: "run_cancelled" };
      }
      let workspaceReply:((gate:{allowed:boolean;reason?:string;deadline_signal?:AbortSignal})=>Promise<RunAdapterResultEnvelope>)|undefined;
      let adapterResult: RunAdapterResultEnvelope;
      try {
        await assertDomainRunDispatch(this.config, effectiveRun);
      await assertKnowledgeExtractionRunDispatch(this.config,effectiveRun);
      await (await import('./closedAnswerRun.js')).assertClosedAnswerMayStart(this.config, effectiveRun);
        adapterResult = await this.invokeAdapter(
          effectiveRun,
          {
            ...inputWithPreparedRuntime(effectiveInput, preparedRuntime),
            invocation_delivery: preparedRuntime.invocation_delivery ?? undefined,
            invocation_attempts: preparedRuntime.invocation_attempts ?? undefined,
            execution_port: preparedRuntime.execution_port,
            workspace_reply_sink:(finish,release)=>{workspaceReply=finish;workspaceReplyClose=release},
          },
        );
      } catch (error) {
        if (preparedRuntime.invocation_delivery && preparedRuntime.invocation_attempts) {
          await preparedRuntime.invocation_attempts.acknowledge(
            preparedRuntime.invocation_delivery,
            adapterFailureEnvelope(
              effectiveRun,
              "runtime_adapter_transport_failed",
              "The runtime adapter transport failed before returning a result.",
            ),
          );
          await preparedRuntime.invocation_attempts.finalize(
            preparedRuntime.invocation_delivery,
            "runtime_adapter_transport_failed",
          );
        }
        throw error;
      }
      adapterResult = withCliUsageDiagnostics(adapterResult, preparedRuntime.invocation_delivery);
      if (!workspaceReply&&preparedRuntime.invocation_delivery && preparedRuntime.invocation_attempts) {
        await preparedRuntime.invocation_attempts.acknowledge(preparedRuntime.invocation_delivery, adapterResult);
        await preparedRuntime.invocation_attempts.finalize(
          preparedRuntime.invocation_delivery,
          adapterResult.error_code ?? null,
        );
      }
      if (preparedRuntime.exchange) {
        const exchange = await (preparedRuntime.execution_port?.runExchange ?? this.runExchange).collect(
          preparedRuntime.exchange,
          preparedRuntime.run_input.output_contract.required_outputs,
        );
        const exchangeFailure = adapterResult.success && exchange.errors.length > 0;
        adapterResult = {
          ...adapterResult,
          success: adapterResult.success && !exchangeFailure,
          error_code: exchangeFailure
            ? "run_exchange_output_validation_failed"
            : adapterResult.error_code,
          error_message: exchangeFailure
            ? exchange.errors.join("; ")
            : adapterResult.error_message,
          output_json: {
            ...recordValue(adapterResult.output_json),
            ...(exchange.reported_status === "rejected" ? { status: "rejected" } : {}),
            output_manifest: exchange.manifest,
          },
          exchange_artifact_paths: exchange.artifact_paths,
          runtime_events: [
            ...runtimeSemanticEvents(adapterResult),
            {
              schema_version: "runtime_event.v1",
              type: "output_validation_completed",
              occurred_at: adapterResult.completed_at ?? new Date().toISOString(),
              call_id: null,
              summary: exchange.errors.length > 0
                ? "Run Exchange output validation failed."
                : "Run Exchange output validation completed.",
              metadata_json: {
                output_count: exchange.manifest.length,
                invalid_count: exchange.manifest.filter((item) =>
                  item.status === "missing" || item.status === "invalid" || item.status === "oversized"
                ).length,
              },
            } satisfies RuntimeSemanticEvent,
          ],
        };
      }
      await this.appendRuntimeSemanticEvents(effectiveRun, adapterResult);
      const executionIdentity = input.job_id ?? step?.id ?? effectiveRun.id;
      let completedAt = adapterResult.completed_at ?? new Date().toISOString();
      let adapterTerminalStatus = terminalStatusFromAdapter(adapterResult);
      let currentAfterAdapter = await this.repository.getRun(running.space_id, running.id);
      // Woken for a person's message only: the Run still waits for its delegated Agents.
      if (currentAfterAdapter?.status === "running" && await this.repository.parkObservingRunAgain?.(currentAfterAdapter, {
        answered: adapterResult.success, paused_at: new Date().toISOString() })) {
        currentAfterAdapter = await this.repository.getRun(running.space_id, running.id);
      }
      if (observingWaitOf(effectiveRun) && adapterResult.success && currentAfterAdapter?.status === "waiting_for_dependency") {
        await this.postObservingAnswer(effectiveRun, adapterResult.output_text);
      }
      if(workspaceReply&&currentAfterAdapter&&['waiting_for_review','waiting_for_dependency'].includes(currentAfterAdapter.status)&&preparedRuntime.invocation_delivery&&preparedRuntime.invocation_attempts){await preparedRuntime.invocation_attempts.acknowledge(preparedRuntime.invocation_delivery,adapterResult);await preparedRuntime.invocation_attempts.finalize(preparedRuntime.invocation_delivery,adapterResult.error_code??null);}
      // A parked turn is not a free turn. The ACP prompt that produced the
      // delegation or the authorization request spent tokens before the Run
      // stopped, and the Run resumes on the same cost cap and quota, so meter
      // it here as well as on the terminal path below.
      if (
        currentAfterAdapter?.status === "waiting_for_review"
        || currentAfterAdapter?.status === "waiting_for_dependency"
      ) {
        await this.recordLocalCliUsageBestEffort(effectiveRun, adapterResult, executionIdentity, runAttemptNumber);
        // The next attempt resumes the session this one parked in: the one
        // the runtime reported, not the Run's creation-time session, which
        // would start yet another session when the two differ.
        const parkedSession = stringConfigValue(recordValue(adapterResult.metadata_json).external_session_id);
        if (parkedSession && running.host_task_thread_id) {
          await this.repository.recordParkedHostThreadSession?.({
            run_id: running.id,
            space_id: running.space_id,
            vendor_session_id: parkedSession,
            launch_id: stringConfigValue(recordValue(adapterResult.metadata_json).launch_id) ?? null,
          });
        }
      }
      if (currentAfterAdapter?.status === "running" && adapterResult.error_code === SUBSCRIPTION_QUOTA_EXHAUSTED) {
        const metadata = recordValue(adapterResult.metadata_json);
        await this.recordInterruptedSessionBestEffort(running, SUBSCRIPTION_QUOTA_EXHAUSTED, {
          session_id: stringConfigValue(metadata.external_session_id), launch_id: stringConfigValue(metadata.launch_id),
          context_window: recordValue(adapterResult.output_json).context_window,
        });
      }
      if ((currentAfterAdapter?.status === "waiting_for_review" || currentAfterAdapter?.status === "waiting_for_dependency")
        && recordValue(adapterResult.metadata_json).execution_workspace && this.config.databaseUrl) {
        // Freeze a yielded parent's actual files before any child is admitted.
        await checkpointWorkspaceRun(getDbPool(this.config.databaseUrl), running.id, running.space_id,undefined,this.config.workspaceRoot);
      }
      // A tool call mid-run (e.g. `authorization.request`) can pause the Run
      // to `waiting_for_review` transactionally, independent of the adapter's
      // own terminal result. Report that pause instead of overwriting it with
      // a terminal status — the domain, not this transport-generic check, is
      // what set it.
      if (currentAfterAdapter?.status === "waiting_for_review") {
        return {
          run_id: running.id,
          status: "waiting_for_review",
          error_code: "authorization_request_pending",
        };
      }
      if (currentAfterAdapter?.status === "waiting_for_dependency") {
        dependencyWaited = true;
        if (step) await this.updateRunStepStatusBestEffort({
          step_id: step.id,
          run_id: running.id,
          space_id: running.space_id,
          status: "waiting_for_dependency",
          ended_at: adapterResult.completed_at ?? new Date().toISOString(),
          output_summary: "Run paused until its delegated Agent results are terminal.",
        });
        // The ACP request may finish its current turn after the wait tool
        // returns, but the durable Run transition is authoritative: discard
        // that tail output and resume this same Run only through the group
        // lifecycle projector after every dependency completes.
        return {
          run_id: running.id,
          status: "waiting_for_dependency",
          skipped: true,
          skip_reason: "run_waiting_for_dependency",
        };
      }
      const workspaceRepair=Boolean(recordValue(effectiveRun.contract_snapshot_json).workspace_integration_id);
      let verificationResults: VerificationResultRecord[] = [];
      let semanticFailure = semanticRunFailure(adapterResult, []);
      let validationStarted = false;
      // Delivery persists accumulated input taint after `effectiveRun` was
      // loaded. Carry the live values into every output-producing consumer so
      // materialization and patch collection cannot publish with stale
      // visibility authority.
      const materializationRun: RunRecord = currentAfterAdapter
        ? {
            ...effectiveRun,
            has_context_taint: currentAfterAdapter.has_context_taint,
            context_taint_json: currentAfterAdapter.context_taint_json,
          }
        : effectiveRun;
      const workspaceInfo=(recordValue(adapterResult.metadata_json).execution_workspace??recordValue(adapterResult.metadata_json).execution_workspace_ref) as {id?:unknown;generation?:unknown;start_commit?:string}|undefined;
      const ref=workspaceInfo?ExecutionWorkspaceRefSchema.safeParse(workspaceInfo && {id:workspaceInfo.id,generation:workspaceInfo.generation,...((workspaceInfo as {integration_id?:string}).integration_id?{integration_id:(workspaceInfo as {integration_id?:string}).integration_id}:{})}):null;
      if(ref?.success)Object.assign(materializationRun,{execution_workspace:ref.data,execution_workspace_access:recordValue(adapterResult.metadata_json).execution_workspace_access??[],execution_workspace_location:recordValue(adapterResult.metadata_json).execution_workspace_location});
      const materialization = { items: [], errors: [] } as {
        items: RunMaterializationItemSummary[];
        errors: string[];
      };
      if (this.adapters.verificationEngine && adapterResult.success && !semanticFailure && !workspaceRepair) {
        await this.appendRunEventBestEffort({
          run_id: running.id,
          space_id: running.space_id,
          event_type: "validation_started",
          status: "running",
          project_folder_id: running.project_folder_id,
          metadata_json: { verifier_version: "verification_engine.v1" },
        });
        validationStarted = true;
        verificationResults = await this.adapters.verificationEngine.verify({
          run: materializationRun,
          workspace_publication_pending:recordValue(adapterResult.metadata_json).workspace_publication_pending===true,
          execution_target: verificationTarget(preparedRuntime?.execution_port, materializationRun),
          base_commit_sha: preparedRuntime?.base_commit_sha ?? taskWorktreeOf(adapterResult)?.start_commit ?? workspaceInfo?.start_commit ?? null,
          output_json: adapterResult.output_json,
          materialization_items: [],
          host_kind: preparedRuntime?.execution_port?.hostKind,
        }, "pre_materialization");
        semanticFailure = semanticRunFailure(adapterResult, verificationResults);
      }
      if (adapterResult.success && !semanticFailure && !workspaceRepair) {
        if (this.adapters.materializer) {
          const persisted = await this.adapters.materializer.materializeAdapterResult({
            run: materializationRun,
            adapterResult,
            sandbox_cwd: preparedRuntime?.sandbox_cwd ?? null,
            exchange_output_cwd: preparedRuntime?.exchange?.output_dir ?? null,
          }, {
            proposal_status: "staged",
          });
          materialization.items.push(...persisted.items);
          materialization.errors.push(...persisted.errors);
        }
        const codePatch = await this.collectCodePatch(
          materializationRun,
          preparedRuntime,
          "staged",
        );
        if (codePatch) {
          materialization.items.push(codePatch.item);
          materialization.errors.push(...codePatch.errors);
        }
        if (this.adapters.verificationEngine) {
          const postMaterialization = await this.adapters.verificationEngine.verify({
            run: materializationRun,
            workspace_publication_pending:recordValue(adapterResult.metadata_json).workspace_publication_pending===true,
            execution_target: verificationTarget(preparedRuntime?.execution_port, materializationRun),
            base_commit_sha: preparedRuntime?.base_commit_sha ?? taskWorktreeOf(adapterResult)?.start_commit ?? workspaceInfo?.start_commit ?? null,
            output_json: adapterResult.output_json,
            materialization_items: materialization.items,
            host_kind: preparedRuntime?.execution_port?.hostKind,
          }, "post_materialization");
          verificationResults.push(...postMaterialization);
          semanticFailure = semanticRunFailure(
            adapterResult,
            postMaterialization,
          );
        }
      }
      if (validationStarted) {
        await this.appendRunEventBestEffort({
          run_id: running.id,
          space_id: running.space_id,
          event_type: "validation_completed",
          status: verificationStatus(verificationResults),
          project_folder_id: running.project_folder_id,
          metadata_json: {
            verifier_version: "verification_engine.v1",
            result_count: verificationResults.length,
            failed_count: verificationResults.filter((result) => result.status === "failed" || result.status === "error").length,
          },
        });
      }
      const usageRecorded = await this.recordLocalCliUsageBestEffort(
        effectiveRun,
        adapterResult,
        executionIdentity,
        runAttemptNumber,
      );
      const configuredMaxCost = recordValue(
        effectiveRun.contract_snapshot_json,
      ).max_cost;
      if (
        !usageRecorded
        && typeof configuredMaxCost === "number"
        && Number.isFinite(configuredMaxCost)
        && configuredMaxCost >= 0
      ) {
        semanticFailure = {
          error_code: "usage_recording_failed",
          error_message:
            "CLI usage could not be recorded, so automatic retry is held to preserve the Run cost cap.",
        };
      }
      const toolDegradation = adapterResult.success
        ? await this.governedToolDegradation(running,Boolean(workspaceReply)&&recordValue(adapterResult.metadata_json).workspace_native_settled===true)
        : null;
      if(workspaceReply){
        // Tool degradation and partial materialization do not withhold the
        // answer: the Run settles as `degraded` below, exactly as a Run without
        // a workspace reply does, and the person still receives the reply.
        const finished=await workspaceReply({allowed:adapterResult.success&&!semanticFailure,reason:semanticFailure?.error_code??adapterResult.error_code??undefined});
        adapterResult={...finished,output_json:{...recordValue(adapterResult.output_json),...recordValue(finished.output_json)} as RunAdapterResultEnvelope['output_json']};
        completedAt=adapterResult.completed_at??new Date().toISOString();adapterTerminalStatus=terminalStatusFromAdapter(adapterResult);
        if(Array.isArray(recordValue(adapterResult.metadata_json).workspace_integrations)&&this.config.databaseUrl)verificationResults=await new PgRunRepository(getDbPool(this.config.databaseUrl)).listVerificationResults(running.space_id,running.id);
        if(preparedRuntime.invocation_delivery&&preparedRuntime.invocation_attempts){await preparedRuntime.invocation_attempts.acknowledge(preparedRuntime.invocation_delivery,adapterResult);await preparedRuntime.invocation_attempts.finalize(preparedRuntime.invocation_delivery,adapterResult.error_code??null);}
      }
      const terminalStatus = semanticFailure
        ? "failed"
        : adapterResult.success && (materialization.errors.length > 0 || toolDegradation)
          ? "degraded"
          : adapterTerminalStatus;
      const taskBranch = await this.settleTaskRunBestEffort(
        running,
        materializationRun,
        preparedRuntime?.execution_port,
        adapterResult,
        terminalStatus,
      );

      await this.appendMaterializationEvents(running, materialization.items);
      if (step) await this.updateRunStepStatusBestEffort({
        step_id: step.id,
        run_id: running.id,
        space_id: running.space_id,
        status: adapterResult.success ? "succeeded" : "failed",
        ended_at: completedAt,
        output_summary: adapterResult.success ? summarizeOutput(adapterResult.output_text) : null,
        error_type: adapterResult.error_code ?? null,
        error_message: adapterResult.error_message ?? null,
      });
      await this.appendRunEventBestEffort({
        run_id: running.id,
        space_id: running.space_id,
        event_type: "adapter_completed",
        status: adapterResult.success ? "succeeded" : "failed",
        step_id: step?.id ?? null,
        summary: adapterResult.success
          ? "Runtime adapter completed successfully."
          : "Runtime adapter failed.",
        error_code: adapterResult.error_code ?? null,
        error_message: adapterResult.error_message ?? null,
        project_folder_id: running.project_folder_id,
        metadata_json: {
          runtime_key: adapterResult.runtime_key,
          adapter_kind: adapterResult.adapter_kind,
          exit_code: adapterResult.exit_code,
        },
      });
      if (toolDegradation) {
        await this.appendRunEventBestEffort({
          run_id: running.id,
          space_id: running.space_id,
          event_type: "warning",
          status: "warning",
          step_id: step?.id ?? null,
          summary: `Governed tools were unavailable and the Run answered without them: ${toolDegradation.tool_names.join(", ")}.`,
          error_code: "managed_tool_degraded",
          error_message: null,
          project_folder_id: running.project_folder_id,
          metadata_json: {
            event_code: "managed_tool_degraded",
            tool_names: toolDegradation.tool_names,
            error_codes: toolDegradation.error_codes,
          },
        });
      }
      await this.cleanupRuntimeContext(preparedRuntime, run);
      let terminalRun = await this.repository.publishRunTerminal({
        run_id: running.id,
        space_id: running.space_id,
        status: terminalStatus,
        output_text: adapterResult.output_text,
        output_json: canonicalRunOutput({
          success: adapterResult.success && !semanticFailure,
          outputText: adapterResult.output_text,
          structuredSchema: declaredStructuredSchema(running.contract_snapshot_json ?? effectiveRun.contract_snapshot_json),
          outputJson: {
            ...recordValue(outputJsonWithVerification(
              outputJsonWithRuntimeUsage(adapterResult),
              materialization.items,
              materialization.errors,
              verificationResults,
            )),
            ...(taskBranch ? { task_branch: taskBranch } : {}),
            ...(workspaceInfo ? { execution_workspace: workspaceInfo } : {}),
            ...(recordValue(effectiveRun.contract_snapshot_json).execution_workspace_version===1?{
              execution_workspace_location:recordValue(adapterResult.metadata_json).execution_workspace_location??null,
              execution_workspace_access:recordValue(adapterResult.metadata_json).execution_workspace_access??[],
            }:{}),
          },
        }),
        error_json: semanticFailureErrorJson(adapterResult, semanticFailure),
        exit_code: adapterResult.exit_code,
        completed_at: completedAt,
      });
      if (!terminalRun) {
        // Cancellation can linearize before publication by moving the Run to
        // `cancelling`. The execution owner then publishes the cancellation;
        // public cancellation never removes an active execution lock.
        const current = await this.repository.getRun(running.space_id, running.id);
        if (current?.status === "cancelling") {
          terminalRun = await this.repository.publishRunTerminal({
            run_id: running.id,
            space_id: running.space_id,
            status: "cancelled",
            output_text: "",
            output_json: canonicalRunOutput({
              success: false,
              outputText: "",
              // The settle already ran: the Run's commit is on its Task branch
              // whichever terminal state wins.
              outputJson: { error_code: "run_cancelled", ...(taskBranch ? { task_branch: taskBranch } : {}) },
            }),
            error_json: {
              error_code: "run_cancelled",
              error_text: "Run cancellation won the terminal publication race.",
            },
            exit_code: 1,
            completed_at: completedAt,
          });
        }
        if (terminalRun) {
          executionLockHeld = false;
          return {
            run_id: running.id,
            status: "cancelled",
            error_code: "run_cancelled",
          };
        }
        // A hard terminal state published elsewhere owns the result.
        const currentStatus = protocolRunStatus(current?.status ?? "cancelled");
        if (step) await this.updateRunStepStatusBestEffort({
          step_id: step.id,
          run_id: running.id,
          space_id: running.space_id,
          status: "cancelled",
          ended_at: completedAt,
          error_type: "run_cancelled",
          error_message: "Adapter finished after the run was cancelled; result not applied.",
        });
        await this.appendRunEventBestEffort({
          run_id: running.id,
          space_id: running.space_id,
          event_type: "adapter_completed",
          status: "cancelled",
          step_id: step?.id ?? null,
          summary: "Adapter finished after the run was cancelled; result not applied.",
          error_code: "run_cancelled",
          project_folder_id: running.project_folder_id,
          metadata_json: {
            runtime_key: adapterResult.runtime_key,
            adapter_kind: adapterResult.adapter_kind,
            exit_code: adapterResult.exit_code,
          },
        });
        return {
          run_id: running.id,
          status: currentStatus,
          skipped: true,
          skip_reason: "run_already_terminal",
        };
      }
      executionLockHeld = false;
      let finalTerminalRun = terminalRun;
      let returnedStatus: RunJobResult["status"] = terminalStatus;
      let finalizationFailure: RunMaterializationItemSummary | null = null;
      if (this.adapters.materializer && isTerminalRunStatus(terminalStatus)) {
        const finalization = await this.adapters.materializer.finalizeRun(
          finalTerminalRun,
        );
        if (!finalizedForPostRun(finalization)) {
          finalizationFailure = finalization;
          await this.appendFinalizationEvent(running, finalization);
        }
      }
      const currentAfterFinalization = this.adapters.materializer
        ? await this.repository.getRun(running.space_id, running.id)
        : finalTerminalRun;
      if (finalizationFailure) {
        return {
          run_id: running.id,
          status: protocolRunStatus(
            currentAfterFinalization?.status ?? returnedStatus,
          ),
          error_code: "finalization_failed",
          error_text: redactEvidenceText(
            finalizationFailure.error_message ?? "Run finalization failed.",
          ),
        };
      }
      if (
        currentAfterFinalization
        && !isTerminalRunStatus(currentAfterFinalization.status)
      ) {
        returnedStatus = protocolRunStatus(currentAfterFinalization.status);
      } else {
        await this.markDelegatedRunTerminal(
          currentAfterFinalization && isTerminalRunStatus(currentAfterFinalization.status)
            ? currentAfterFinalization
            : finalTerminalRun,
        );
      }
      return {
        run_id: running.id,
        status: returnedStatus,
        error_code: semanticFailure?.error_code ?? adapterResult.error_code ?? null,
        error_text: redactEvidenceText(
          semanticFailure?.error_message ?? adapterResult.error_message,
        ),
      };
    } catch (error) {
      if (error instanceof ResumeCheckBusy) error = new JobDeferredError(error.message, 5_000);
      // An offline Host or a missing exit confirmation is a wait, never proof
      // that the old process stopped. Keep the Run and return the job attempt.
      if (error instanceof JobDeferredError) {
        // Cancellation may have arrived while queued admission held the lock.
        // No launch exists yet; settle it under this owner before returning.
        if (run.status === "queued" && !step) {
          const cancelled=await this.publishPendingCancellation(run,new Date().toISOString());
          if(cancelled){executionLockHeld=false;await this.markDelegatedRunTerminal(cancelled);return {run_id:run.id,status:'cancelled',error_code:'run_cancelled'};}
        }
        throw error;
      }
      const completedAt = new Date().toISOString();
      const message = errorMessage(error);
      if (error instanceof RunApprovalRequiredError) {
        await this.repository.markRunWaitingForReview({
          run_id: run.id,
          space_id: run.space_id,
          approval_code: error.code,
          message,
          risk_level: error.riskLevel,
          paused_at: completedAt,
        });
        return {
          run_id: run.id,
          status: "waiting_for_review",
          error_code: error.code,
        };
      }
      const errorCode =
        error instanceof RunPreparationError ? error.code : "run_orchestration_failed";
      const failureStatus = errorCode === "orphaned" || errorCode === EXECUTION_CONTROLLER_LOST ? "orphaned" : "failed";
      if (step) {
        await this.updateRunStepStatusBestEffort({
          step_id: step.id,
          run_id: run.id,
          space_id: run.space_id,
          status: "failed",
          ended_at: completedAt,
          error_type: errorCode,
          error_message: message,
        });
      }
      await this.appendRunEventBestEffort({
        run_id: run.id,
        space_id: run.space_id,
        attempt_number: interruptedAttemptNumber,
        event_type: "adapter_completed",
        status: "failed",
        step_id: step?.id ?? null,
        summary: "Run orchestration failed before or during adapter execution.",
        error_code: errorCode,
        error_message: message,
        project_folder_id: run.project_folder_id,
        metadata_json: { orchestration_failure: true, ...(receiptStatus ? { interrupted_usage: receiptStatus } : {}) },
      });
      await this.cleanupRuntimeContext(preparedRuntime, run);
      let failedRun = await this.repository.publishRunTerminal({
        run_id: run.id,
        space_id: run.space_id,
        status: failureStatus,
        expected_attempt_number: interruptedAttemptNumber,
        output_text: "",
        output_json: canonicalRunOutput({
          success: false,
          outputText: "",
          outputJson: { error_code: errorCode },
        }),
        error_json: {
          error_code: errorCode,
          error_text: message,
        },
        exit_code: 1,
        completed_at: completedAt,
      });
      if (!failedRun) {
        const current = await this.repository.getRun(run.space_id, run.id);
        if (current?.status === "cancelling") {
          failedRun = await this.repository.publishRunTerminal({
            run_id: run.id,
            space_id: run.space_id,
            status: "cancelled",
            expected_attempt_number: interruptedAttemptNumber,
            output_text: "",
            output_json: canonicalRunOutput({
              success: false,
              outputText: "",
              outputJson: { error_code: "run_cancelled" },
            }),
            error_json: {
              error_code: "run_cancelled",
              error_text: "Run cancellation won the terminal publication race.",
            },
            exit_code: 1,
            completed_at: completedAt,
          });
        }
      }
      if (!failedRun && failureStatus === "orphaned") {
        const current = await this.repository.getRun(run.space_id, run.id);
        return { run_id: run.id, status: protocolRunStatus(current?.status ?? run.status),
          skipped: true, skip_reason: "interrupted_attempt_already_settled" };
      }
      if (failedRun) executionLockHeld = false;
      const finalization = await this.finalizeTerminalRunBestEffort(
        failedRun ?? { ...run, status: failureStatus, ended_at: completedAt },
      );
      const current = this.adapters.materializer
        ? await this.repository.getRun(run.space_id, run.id)
        : failedRun;
      if (finalization && !finalizedForPostRun(finalization)) {
        return {
          run_id: run.id,
          status: protocolRunStatus(current?.status ?? "failed"),
          error_code: "finalization_failed",
          error: finalization.error_message ?? "Run finalization failed.",
        };
      }
      if (current && isTerminalRunStatus(current.status)) {
        await this.markDelegatedRunTerminal(current);
      }
      return {
        run_id: run.id,
        status: protocolRunStatus(current?.status ?? "failed"),
        error_code: errorCode,
        error: message,
      };
    } finally {
      workspaceReplyClose?.();
      await releaseExecutionAuthority();
      if (dependencyWaited) {
        try {
          const current = await this.repository.getRun(run.space_id, run.id);
          if (current?.status === "waiting_for_dependency") {
            // A delegated child is created `queued` with no job; it is
            // admitted when its parent yields. Parking is a yield. Admit
            // those children here. Do not leave a child queued while its
            // parent waits on it.
            await this.delegationProjector?.queueDelegatedChildren?.(current);
            await this.delegationProjector?.reconcileWaitingRun?.(current);
          }
        } catch (error) {
          process.stderr.write(
            `[runs] dependency-wait reconciliation failed for ${run.id}: ${errorMessage(error)}\n`,
          );
        }
      }
    }
  }

  /** What a woken coordinator told the person is said in the conversation now, not folded into the work of a turn that goes on. */
  private async postObservingAnswer(run: RunRecord, text: string | null | undefined): Promise<void> {
    if (!text?.trim() || !run.session_id || !run.agent_id || !this.config.databaseUrl) return;
    try {
      await appendRunInterimReply(getDbPool(this.config.databaseUrl), {
        space_id: run.space_id, session_id: run.session_id, sender_agent_id: run.agent_id, run_id: run.id, content: text.trim() });
    } catch (error) {
      process.stderr.write(`[runs] a waiting coordinator's answer could not be posted for ${run.id}: ${errorMessage(error)}\n`);
    }
  }

  async cancelRun(input: {
    run_id: string;
    space_id: string;
    requested_by_user_id?: string | null;
    reason?: string | null;
  }, recoverConfirmedStop?: (launchId: string) => Promise<void>): Promise<RunJobResult> {
    const requestedAt = new Date().toISOString();
    const loadStart = performance.now();
    const run = await this.repository.getRun(input.space_id, input.run_id);
    recordAfterCommitPhase("cancel_load", performance.now() - loadStart);
    if (!run) {
      return {
        run_id: input.run_id,
        status: "unknown",
        error_code: "run_not_found",
        error: "Run not found in this space.",
      };
    }
    // queued, running, waiting_for_review, and waiting_for_dependency runs are cancellable.
    // A previously-cancelled Run is terminal but may still need finalization
    // reconciliation after an earlier cancellation attempt failed there.
    if (isHardTerminalRunStatus(run.status)) {
      if (run.status === "cancelled") {
        const finalization = await this.finalizeTerminalRunBestEffort(run);
        if (finalization && !finalizedForPostRun(finalization)) {
          return {
            run_id: run.id,
            status: "cancelled",
            error_code: "finalization_failed",
            error: finalization.error_message ?? "Run finalization failed.",
          };
        }
        await this.markDelegatedRunTerminal(run);
      }
      return {
        run_id: run.id,
        status: protocolRunStatus(run.status),
        skipped: true,
        skip_reason: "run_already_terminal",
      };
    }

    const markCancelStart = performance.now();
    const cancellationRequested = this.repository.markRunCancelling
      ? await this.repository.markRunCancelling({
          run_id: run.id,
          space_id: run.space_id,
          requested_at: requestedAt,
          reason: input.reason,
          requested_by_user_id: input.requested_by_user_id,
        })
      : null;
    recordAfterCommitPhase("cancel_mark_cancelling", performance.now() - markCancelStart);
    if (this.repository.markRunCancelling && !cancellationRequested) {
      const current = await this.repository.getRun(input.space_id, run.id);
      return {
        run_id: run.id,
        status: protocolRunStatus(current?.status ?? run.status),
        skipped: true,
        skip_reason: "run_already_terminal",
      };
    }

    const summaryId = pendingAutomaticSummaryId(
      await this.repository.getRun(run.space_id, run.id) ?? run,
    );
    if (summaryId) {
      const summary = await this.repository.getRun(run.space_id, summaryId);
      if (summary && recordValue(summary.model_override_json).automatic_handoff_for === run.id) {
        const stopped = await this.cancelRun({ ...input, run_id: summary.id });
        if (stopped.status === "cancelling") return { ...stopped, run_id: run.id };
      }
    }

    // Cancellation is a two-phase state transition. The run remains
    // cancelling until the Host process has confirmed exit, so a late
    // adapter result cannot be mistaken for a clean
    // cancellation.
    const stopStart = performance.now();
    const {
      process_terminated: processTerminated,
      confirmed_exit: confirmedExit,
      confirmed_host_launch_id: confirmedHostLaunchId,
      force_kill_escalated: forceKillEscalated,
      attempt_number: stoppedAttemptNumber,
    } = await this.executionControl.stop(run);
    recordAfterCommitPhase("cancel_stop_process", performance.now() - stopStart);

    if (!confirmedExit) {
      return {
        run_id: run.id,
        status: "cancelling",
        error_code: "cancel_confirmation_timeout",
        error: "Cancellation was requested but the runtime process has not confirmed exit.",
      };
    }

    const terminalStart = performance.now();
    const updated = await this.repository.markRunTerminal({
      run_id: run.id,
      space_id: run.space_id,
      status: "cancelled",
      expected_attempt_number: stoppedAttemptNumber,
      output_text: "",
      output_json: canonicalRunOutput({
        success: false,
        outputText: "",
        outputJson: { error_code: "run_cancelled" },
      }),
      error_json: {
        error_code: "run_cancelled",
        error_text: input.reason ?? "Run cancelled.",
        requested_by_user_id: input.requested_by_user_id ?? null,
        process_terminated: processTerminated,
        confirmed_exit: confirmedExit,
        force_kill_escalated: forceKillEscalated,
      },
      exit_code: 1,
      completed_at: new Date().toISOString(),
    });
    recordAfterCommitPhase("cancel_mark_terminal", performance.now() - terminalStart);
    if (!updated) {
      const current = await this.repository.getRun(input.space_id, run.id);
      if (current?.status === "cancelling") {
        if (confirmedHostLaunchId) await recoverConfirmedStop?.(confirmedHostLaunchId);
        return { run_id: run.id, status: "cancelling" };
      }
      return {
        run_id: run.id,
        status: protocolRunStatus(current?.status ?? run.status),
        skipped: true,
        skip_reason: "run_already_terminal",
      };
    }
    const finalizeStart = performance.now();
    const finalization = await this.finalizeTerminalRunBestEffort(
      updated ?? { ...run, status: "cancelled", ended_at: new Date().toISOString() },
    );
    recordAfterCommitPhase("cancel_finalize", performance.now() - finalizeStart);
    if (finalization && !finalizedForPostRun(finalization)) {
      return {
        run_id: run.id,
        status: "cancelled",
        error_code: "finalization_failed",
        error: finalization.error_message ?? "Run finalization failed.",
      };
    }
    await this.markDelegatedRunTerminal(updated);
    // Cancellation evidence lives on the run row (error_json carries requester
    // + process_terminated); no run_event is appended (event_type has a closed
    // CHECK constraint with no cancel type).
    return { run_id: run.id, status: "cancelled", error_code: "run_cancelled" };
  }

  private async finalizeTerminalRunBestEffort(
    run: RunRecord,
  ): Promise<RunMaterializationItemSummary | null> {
    if (!this.adapters.materializer) return null;
    try {
      return await this.adapters.materializer.finalizeRun(run);
    } catch (error) {
      return {
        kind: "activity",
        status: "failed",
        error_code: "finalization_failed",
        error_message:
          error instanceof Error ? error.message : "Run finalization failed.",
      };
    }
  }

  /**
   * Enforce runtime.execute using the server policy service. Caller-supplied
   * adapter config is only a local base passed by trusted internal callers;
   * executable paths, permission bypass, and runtime policy never come from
   * the public request.
   * A non-allowed decision throws RunPreparationError (mapped to a terminal
   * failed run by the executeRun catch block).
   */
  private async enforceRuntimePolicy(
    run: RunRecord,
    input: RunExecutionInput,
    hostKind: HostKind,
  ): Promise<ResolvedRuntimePolicy> {
    const runtimeConfig = recordValue(run.runtime_config_json);
    const callerConfig = input.command_source === "http" ? {} : input.adapter_config ?? {};
    const contract = recordValue(run.contract_snapshot_json);
    // The immutable run contract is authoritative. An internal execution
    // caller may supply a fallback risk when the contract has none. It can
    // never downgrade a critical contract to reach a weaker sandbox.
    const riskLevel = stringConfigValue(contract.risk_level) ?? input.risk_level ?? null;
    // Risk decides the level on every path. A daemon run carries the level
    // into its `isolation` policy and the daemon builds the namespace from
    // it. Do not skip the resolution for daemon runs: a CLI run would stay
    // at the creation-time `none`, so a critical Folder-bound run would get
    // a read-write workspace and the shared network.
    //
    // `worktree` and `one_shot_docker` are not daemon workspace kinds. The
    // daemon's workspace is the Location, and the namespace is the isolation.
    // They are carried, and only `read_only` changes what a daemon Run gets.
    const workspaceAccess = contractWorkspaceAccess(run.contract_snapshot_json);
    const requiredSandboxLevel = resolveSandboxLevelForRuntime({
      runtimeKey: run.runtime_key,
      configuredLevel: run.required_sandbox_level,
      riskLevel,
      projectFolderId: run.project_folder_id,
      workspaceAccess,
    });
    // Require the actual Host capability for a personal review. The daemon
    // still verifies its namespace and readiness at launch; ordinary personal
    // writes remain native. Missing capability cannot become writable review.
    const readHostCaps=workspaceAccess==='read'?await this.repository.readOnlyHostCapabilities?.(run):undefined;
    const readOnlyRefusal = readOnlyWorkspaceHostRefusal(workspaceAccess, run.runtime_key, hostKind,readHostCaps);
    if (readOnlyRefusal) throw new RunPreparationError("workspace_read_only_unenforceable", readOnlyRefusal);
    if (requiredSandboxLevel === "one_shot_docker" && isVendorCliAdapter(run.runtime_key)) {
      const spec = getRuntimeAdapterSpec(run.runtime_key);
      if (!spec?.sandbox.supports_one_shot_docker) {
        throw new RunPreparationError(
          "docker_sandbox_not_supported",
          `Runtime adapter '${run.runtime_key}' does not support one-shot Docker execution for critical risk.`,
        );
      }
    }
    const base: ResolvedRuntimePolicy = {
      runtime_key: run.runtime_key ?? null,
      adapter_config: { ...runtimeConfig, ...callerConfig },
      risk_level: riskLevel,
      required_sandbox_level: requiredSandboxLevel,
      policy_decision_record_ids: [],
    };
    const policyRequest: Parameters<typeof enforce>[2] = {
      action: "runtime.execute",
      actor_type: "run",
      actor_id: run.id,
      space_id: run.space_id,
      resource_type: "runtime",
      resource_id: run.runtime_key ?? "default",
      resource_space_id: run.space_id,
      run_id: run.id,
      context: {
        runtime_key: run.runtime_key,
        command_source: input.command_source,
        risk_level: base.risk_level,
        required_sandbox_level: base.required_sandbox_level,
      },
      metadata_json: {
        runtime_key: run.runtime_key,
        command_source: input.command_source,
        required_sandbox_level: base.required_sandbox_level,
      },
      force_record: false,
    };
    if (!this.hasGrantedApproval(run, "policy_requires_approval_runtime_execute")) {
      const decisionId = await this.enforcePolicyRequest(
        policyRequest,
        "policy_requires_approval_runtime_execute",
        "policy_denied_runtime_execute",
        "runtime.execute denied by policy.",
      );
      if (decisionId) base.policy_decision_record_ids.push(decisionId);
    }
    // A Run on the built-in host spends the provider recorded on the row. A
    // paired machine's backend is decided at launch, where its lease is
    // authorized. The key is decided again where it is spent — each
    // managed-API turn and each lease. This check fails the Run before any
    // work starts. Do not treat it as the only check.
    const profile = recordValue(run.runtime_profile_snapshot_json);
    const selectedProviderId = profile.backend_mode === "model_provider"
      ? stringConfigValue(profile.model_provider_id)
      : null;
    if (hostKind === "server" && selectedProviderId) {
      try {
        const authorization = await authorizeCredentialSpend(
          this.config,
          { space_id: run.space_id, provider_id: selectedProviderId, basis: { kind: "run", run } },
          { enforcer: this.adapters.policyEnforcer },
        );
        if (authorization.policy_decision_record_id) {
          base.policy_decision_record_ids.push(authorization.policy_decision_record_id);
        }
      } catch (error) {
        if (error instanceof CredentialSpendDeniedError) {
          throw new RunPreparationError("policy_denied_runtime_use_credential", error.message);
        }
        throw error;
      }
    }
    // Every CLI run is dispatched to a host daemon, which runs the copy it
    // installed under that copy's own login. Do not resolve a runtime-tool
    // version or gate a `cli_profile` credential here. The
    // `runtime.use_credential` gate is the ModelProvider one above, keyed on
    // `hostKind`, which covers the built-in host's runs.
    return base;
  }


  private async enforcePolicyRequest(
    policyRequest: Parameters<typeof enforce>[2],
    requiresApprovalCode: string,
    deniedCode: string,
    fallbackMessage: string,
  ): Promise<string | null> {
    const policy = this.adapters.policyEnforcer
      ? await this.adapters.policyEnforcer(policyRequest)
      : await enforce(this.config, await loadActionRegistry(), policyRequest);
    if (policy.status !== "allow") {
      // An approval pause records the gate's risk, which decides who may grant
      // it; a gate that asked for approval without a decision is refused.
      if (policy.error_code === "policy_requires_approval" && policy.decision) {
        throw new RunApprovalRequiredError(requiresApprovalCode, policy.message ?? fallbackMessage, policy.decision.risk_level);
      }
      throw new RunPreparationError(deniedCode, policy.message ?? fallbackMessage);
    }
    return policy.policy_decision_record_id ?? null;
  }

  private hasGrantedApproval(run: RunRecord, approvalCode: string): boolean {
    const snap = recordValue(run.permission_snapshot_json);
    const grants = snap?.policy_grants;
    if (!Array.isArray(grants)) return false;
    return grants.some(
      (g) => typeof g === "object" && g !== null && (g as Record<string, unknown>).approval_code === approvalCode,
    );
  }

  /**
   * Which port executes this run: the server's own process, or a host daemon.
   *
   * The runtime decides. Every `local_cli` adapter goes to a daemon — the
   * built-in host's for a run with nothing bound or a server Location, a
   * paired machine's for a remote Location — while every other family runs
   * in-process here, because there is no subprocess to hand it to. A daemon
   * port carries the Host id and, for a Location-bound run, the physical
   * Location; the local filesystem branches are keyed off the same predicate,
   * so a daemon run never touches a path the server would have prepared.
   */
  private async resolveExecutionPort(run: RunRecord): Promise<HostExecutionPort> {
    const profile = recordValue(run.runtime_profile_snapshot_json);
    const executionHostId = stringConfigValue(profile.execution_host_id);
    const workspace = launchWorkspaceFromSnapshot(profile.workspace);
    const workspaceAccess = workspaceAccessFromSnapshot(profile.workspace_access);
    const daemonRun = dispatchesToHostDaemon(run.runtime_key);
    if ((!run.project_folder_id && !run.workspace_location_id && !executionHostId) || !this.hostKindResolver) {
      if (workspaceAccess.length > 0) {
        throw new RunPreparationError(
          "conversation_workspace_access_unavailable",
          "Conversation attachments require a configured execution context.",
        );
      }
      // A CLI run executes on a host, and only with a container to be an
      // Agent's profile in. A managed workspace names a Conversation or a
      // direct owner, which is what B68 keys a runtime profile by. A run with
      // neither has no container. Do not invent a per-run one: a profile that
      // dies with its run takes the session the next turn would resume. Such a
      // run reaches the registry's fail-closed entry instead of executing
      // somewhere undefined.
      if (daemonRun && workspace?.kind === "managed") {
        return new HostDaemonExecutionAdapter("server", await this.builtinHostId(), null, null, workspace, workspaceAccess);
      }
      return this.serverExecutionPort;
    }
    if (!this.config.databaseUrl && workspaceAccess.length > 0) {
      throw new RunPreparationError(
        "conversation_workspace_access_unavailable",
        "Conversation attachments require database-backed execution context.",
      );
    }
    const resolved = await this.hostKindResolver({
      executionHostId,
      workspaceLocationId: run.workspace_location_id ?? null,
      projectFolderId: run.project_folder_id ?? null,
      spaceId: run.space_id,
    });
    if (resolved.hostKind === "server" && !daemonRun) {
      const workspaceMounts = await this.resolveServerWorkspaceMounts(
        run.space_id,
        resolved.hostId,
        workspaceAccess,
      );
      return new ServerHostExecutionAdapter(
        this.adapters.workspaceManager,
        this.adapters.codePatchCollector,
        this.runExchange,
        workspaceMounts,
      );
    }
    const effectiveWorkspaceAccess = resolved.hostKind === "server"
      ? await this.resolveBuiltinWorkspaceAccess(run.space_id, resolved.hostId, workspaceAccess)
      : workspaceAccess;
    return new HostDaemonExecutionAdapter(
      resolved.hostKind,
      resolved.hostId,
      resolved.workspaceLocationId,
      resolved.hostKind === "server"
        ? await this.builtinLocationRelativePath(resolved.workspaceLocationId)
        : null,
      workspace,
      effectiveWorkspaceAccess,
    );
  }

  /**
   * The instance's own execution host, bootstrapped on first use like every
   * other reader of it. Cached because it is one row that never changes and
   * every unbound CLI run needs it.
   */
  /**
   * A server Location's path relative to the instance workspace root.
   *
   * The built-in host's daemon never ran `workspace add`, so it has no
   * registered path for a Location the control plane created — and without
   * this a Run dispatched to a server Location fails at launch with "no local
   * path registered". ADR 0016 §4 keeps `root_path` populated exactly for
   * these Locations. The server can answer here and cannot for a
   * paired host.
   */
  private async builtinLocationRelativePath(locationId: string | null): Promise<string | null> {
    if (!locationId || !this.config.databaseUrl) return null;
    const row = await getDbPool(this.config.databaseUrl).query<{ root_path: string | null }>(
      `SELECT root_path FROM workspace_locations WHERE id = $1 LIMIT 1`,
      [locationId],
    );
    const rootPath = row.rows[0]?.root_path;
    if (!rootPath) return null;
    const relative = relativePath(this.config.workspaceRoot, rootPath);
    // A path outside the instance's own root is not a server Location
    // (ADR 0016 §4). Do not name it. Sending it would hand the daemon a path
    // it rejects.
    return relative && !relative.startsWith("..") && !isAbsolute(relative) ? relative : null;
  }

  private async builtinHostId(): Promise<string> {
    if (this.builtinHostResolver) return this.builtinHostResolver();
    if (!this.config.databaseUrl) {
      throw new RunPreparationError(
        "execution_host_unavailable",
        "Dispatching a CLI runtime requires the built-in execution host, which needs a database.",
      );
    }
    // Cache the answer, not the attempt: a rejected promise left here would
    // fail every later unbound CLI Run in this worker until a restart.
    this.builtinHostIdPromise ??= new PgHostRepository(getDbPool(this.config.databaseUrl))
      .ensureServerHostId()
      .catch((error: unknown) => {
        this.builtinHostIdPromise = null;
        throw error;
      });
    return this.builtinHostIdPromise;
  }

  private async resolveServerWorkspaceMounts(
    spaceId: string,
    hostId: string,
    access: Array<{ workspace_location_id: string; access_mode: "read" | "write" }>,
  ): Promise<Array<{ workspace_location_id: string; access_mode: "read" | "write"; path: string }>> {
    if (access.length === 0) return [];
    const result = await getDbPool(this.config.databaseUrl!).query<{
      id: string;
      root_path: string | null;
      execution_host_id: string;
      status: string;
      execution_ready: boolean;
    }>(
      `SELECT id, root_path, execution_host_id, status, execution_ready
         FROM workspace_locations
        WHERE space_id = $1 AND id = ANY($2::varchar[])`,
      [spaceId, access.map((item) => item.workspace_location_id)],
    );
    const locations = new Map(result.rows.map((row) => [row.id, row]));
    return access.map((item) => {
      const location = locations.get(item.workspace_location_id);
      if (!location || location.execution_host_id !== hostId
        || !["active", "stale"].includes(location.status)
        || location.execution_ready !== true) {
        throw new RunPreparationError(
          "conversation_workspace_access_unavailable",
          "A Conversation attachment is no longer available on the execution Host.",
        );
      }
      const path = locationAbsoluteRoot(location, this.config.workspaceRoot);
      const root = resolve(this.config.workspaceRoot);
      if (path !== root && !path.startsWith(`${root}${sep}`)) {
        throw new RunPreparationError(
          "conversation_workspace_access_unsupported",
          "This server Host cannot safely mount an attached Folder outside its managed workspace root.",
        );
      }
      return { ...item, path };
    });
  }

  private async resolveBuiltinWorkspaceAccess(
    spaceId: string,
    hostId: string,
    access: Array<{ workspace_location_id: string; access_mode: "read" | "write" }>,
  ): Promise<Array<{ workspace_location_id: string; access_mode: "read" | "write"; workspace_relative_path: string }>> {
    if (access.length === 0) return [];
    const result = await getDbPool(this.config.databaseUrl!).query<{
      id: string;
      root_path: string | null;
      execution_host_id: string;
      execution_host_kind: string;
      status: string;
      execution_ready: boolean;
    }>(
      `SELECT id, root_path, execution_host_id, execution_host_kind, status, execution_ready
         FROM workspace_locations
        WHERE space_id = $1 AND id = ANY($2::varchar[])`,
      [spaceId, access.map((item) => item.workspace_location_id)],
    );
    const locations = new Map(result.rows.map((row) => [row.id, row]));
    const root = resolve(this.config.workspaceRoot);
    return access.map((item) => {
      const location = locations.get(item.workspace_location_id);
      if (!location || location.execution_host_id !== hostId
        || location.execution_host_kind !== "server"
        || !["active", "stale"].includes(location.status)
        || location.execution_ready !== true) {
        throw new RunPreparationError(
          "conversation_workspace_access_unavailable",
          "A Conversation attachment is no longer available on the built-in execution Host.",
        );
      }
      const absolutePath = locationAbsoluteRoot(location, this.config.workspaceRoot);
      const relative = relativePath(root, absolutePath);
      if (isAbsolute(relative) || relative === ".." || relative.startsWith(`..${sep}`)) {
        throw new RunPreparationError(
          "conversation_workspace_access_unsupported",
          "This built-in Host cannot safely resolve an attached Folder outside its managed workspace root.",
        );
      }
      return { ...item, workspace_relative_path: relative || "." };
    });
  }

  private async prepareRuntimeContext(
    run: AgentRunRecord,
    input: RunExecutionInput,
    control: ExecutionControlSnapshot | null,
    executionPort: HostExecutionPort,
    effectiveBindings?: EffectiveRunContextBindings,
  ): Promise<PreparedRuntimeContext> {
    // A caller-supplied working directory is a path on *this* machine. For a
    // run handed to a daemon it names nothing the run will ever see, and
    // carrying it would let every local-filesystem branch downstream believe
    // this run has a server workspace. Dropped here, once, rather than guarded
    // at each of those branches.
    const serverSandboxCwd = dispatchesToHostDaemon(run.runtime_key) ? null : input.sandbox_cwd ?? null;
    const prepared: PreparedRuntimeContext = {
      prompt: input.prompt ?? run.prompt ?? null,
      sandbox_cwd: serverSandboxCwd,
      context_cwd: serverSandboxCwd,
      context_text: input.context_text ?? null,
      adapter_config: { ...(input.adapter_config ?? {}) },
      risk_level: input.risk_level ?? null,
      cleanup: null,
      sandbox_kind: null,
      base_commit_sha: null,
      run_input: input.run_input ?? assembleRunInputEnvelope(run, {
        prompt: input.prompt,
        riskLevel: input.risk_level,
      }),
      exchange: null,
      invocation_delivery: null,
      invocation_attempts: null,
      execution_port: null,
    };

    try {
      prepared.execution_port = executionPort;
      // The vendor session a Run resumes is the host thread's
      // (`hosts/threadDispatchInputs.ts`), read after any pending claim into
      // `adapter_config.remote_resume_session_id`. The CLI holds the
      // conversation; the Context Event ledger is audit, not prompt.
      // Unreachable. Every `local_cli` adapter is a daemon run, so this
      // condition is false. A CLI run's working directory belongs to the
      // daemon.
      if (isVendorCliAdapter(run.runtime_key) && !prepared.sandbox_cwd && !dispatchesToHostDaemon(run.runtime_key)) {
        const scope = workingDirScopeForLevel(run.required_sandbox_level);
        if (scope === "ephemeral") {
          // Run-scope sandbox: the server owns provisioning + teardown of a throwaway
          // working dir. No git, no persistent workspace.
          prepared.sandbox_cwd = await prepareEphemeralDir(
            this.config.sandboxRoot,
            run.space_id,
            run.id,
          );
          prepared.cleanup = {
            cleanup_kind: EPHEMERAL_CLEANUP_KIND,
            sandbox_cwd: prepared.sandbox_cwd,
            project_folder_root: null,
          };
          prepared.sandbox_kind = "ephemeral";
          await this.appendRunEventBestEffort({
            run_id: run.id,
            space_id: run.space_id,
            event_type: "sandbox_created",
            status: "succeeded",
            project_folder_id: run.project_folder_id,
            metadata_json: {
              required_sandbox_level: run.required_sandbox_level,
              sandbox_kind: "ephemeral",
            },
          });
        } else if (scope === "read_only" || scope === "worktree") {
          const manager = prepared.execution_port?.workspaceManager;
          if (!manager) {
            throw new RunPreparationError(
              "workspace_prepare_failed",
              "server run execution requires a native workspace manager for worktree sandbox.",
            );
          }
          const workspaceResult = await manager.prepareRunWorkspace(run);
          prepared.sandbox_cwd = workspaceResult.sandbox_cwd;
          prepared.context_cwd = workspaceResult.context_cwd;
          prepared.cleanup = {
            cleanup_kind: workspaceResult.cleanup_kind,
            sandbox_cwd: workspaceResult.context_cwd ?? prepared.sandbox_cwd,
            project_folder_root: workspaceResult.project_folder_root,
          };
          prepared.sandbox_kind = workspaceResult.sandbox_kind;
          prepared.base_commit_sha = workspaceResult.base_commit_sha;
          if (prepared.sandbox_cwd) {
            await this.appendRunEventBestEffort({
              run_id: run.id,
              space_id: run.space_id,
              event_type: "sandbox_created",
              status: "succeeded",
              project_folder_id: run.project_folder_id,
              metadata_json: {
                required_sandbox_level: run.required_sandbox_level,
                sandbox_kind: workspaceResult.sandbox_kind,
                base_commit_sha: workspaceResult.base_commit_sha,
                project_folder_is_dirty: workspaceResult.project_folder_is_dirty,
              },
            });
          }
        }
      }

      // Every Agent runtime, whether its ACP daemon is paired or built in,
      // obtains authorized context only from the Gateway. The work surface is
      // separate reachability for live actions; it is not a substitute for
      // retrieval, memory, or the audited Delivery.
      if (this.runtimeContextGateway) {
        if (!control || !effectiveBindings?.workContextSetupRef) {
          throw new RunPreparationError(
            "runtime_context_authority_missing",
            "Agent execution requires a persisted control and Work Context Setup.",
          );
        }
        const attempts = createRunInvocationAttemptLifecycle({
          gateway: this.runtimeContextGateway,
          run,
          control,
          model: resolvedRunModel(run, input.model),
          turn: {
            work_context_scope_id: effectiveBindings.workContextScopeId,
            expected_setup_version: Number(effectiveBindings.workContextSetupRef.version),
            current_message_ref: currentRuntimeContextInputRef(run),
            one_off_refs: [],
            retrieval_intent: await retrievalIntentFor(input.retrieval_intent ?? runAssignedTask(run) ?? input.prompt),
            invocation_purpose: "agent_task",
          },
        });
        prepared.invocation_attempts = attempts;
        prepared.invocation_delivery = await attempts.prepare();
        await this.prepareRunExchange(run, prepared);
        return prepared;
      }

      throw new RunPreparationError(
        "runtime_context_gateway_unavailable",
        "Managed execution requires the Runtime Context Gateway.",
      );
    } catch (error) {
      await this.cleanupRuntimeContext(prepared, run);
      // The delivery transaction has rolled back. Retire only the rejected session so
      // the next turn uses the ordinary fresh-session path, even if the pointer moved.
      if (error instanceof RevokedResumeResourceError && this.config.databaseUrl) {
        await error.retireSession(getDbPool(this.config.databaseUrl));
      }
      throw toRunPreparationError(error, "runtime_context_delivery_failed");
    }
  }

  private async cleanupRuntimeContext(
    prepared: PreparedRuntimeContext | null,
    run: RunRecord,
  ): Promise<void> {
    const executionPort = prepared?.execution_port ?? this.serverExecutionPort;
    if (prepared?.exchange) {
      await executionPort.runExchange.cleanup(prepared.exchange).catch(() => {});
      prepared.exchange = null;
    }
    if (!prepared?.cleanup) return;
    // server-owned ephemeral dir: remove directly.
    if (prepared.cleanup.cleanup_kind === EPHEMERAL_CLEANUP_KIND) {
      try {
        await removeEphemeralDir(this.config.sandboxRoot, prepared.cleanup.sandbox_cwd);
      } catch {
        return;
      }
      prepared.cleanup = null;
      return;
    }
    if (!executionPort.workspaceManager) return;
    try {
      await executionPort.workspaceManager.cleanupRunWorkspace({
        runId: run.id,
        spaceId: run.space_id,
        cleanupKind: prepared.cleanup.cleanup_kind,
        sandboxCwd: prepared.cleanup.sandbox_cwd,
        workspaceRoot: prepared.cleanup.project_folder_root,
      });
    } catch {
      return;
    }
    prepared.cleanup = null;
  }

  private async prepareRunExchange(
    run: RunRecord,
    prepared: PreparedRuntimeContext,
  ): Promise<void> {
    // A daemon Run returns here. Its outputs are the diff and the files it
    // uploads from `$RAINVER_OUTPUT_DIR`, which `recordOutputArtifacts`
    // matches against the Task's declared outputs. Do not prepare an Exchange
    // for it. The Exchange is a pair of directories the server stages, and a
    // daemon Run has no such pair. Guard on the runtime, not on `sandbox_cwd`
    // being absent: a caller can supply that path, and preparing an Exchange
    // would fail the run.
    if (dispatchesToHostDaemon(run.runtime_key)) return;
    if (!isVendorCliAdapter(run.runtime_key) || !prepared.sandbox_cwd) return;
    const executionPort = prepared.execution_port ?? this.serverExecutionPort;
    prepared.exchange = await executionPort.runExchange.prepare(
      run.space_id,
      run.id,
      prepared.run_input,
    );
    prepared.adapter_config.run_exchange_input_dir = prepared.exchange.input_dir;
    prepared.adapter_config.run_exchange_output_dir = prepared.exchange.output_dir;
    prepared.prompt = [
      prepared.prompt,
      "Run Exchange: read the runtime-neutral input manifest at " +
        "$RAINVER_EXCHANGE_INPUT. Write declared file outputs only beneath " +
        "$RAINVER_EXCHANGE_OUTPUT. Do not modify the input manifest.",
    ].filter((part): part is string => Boolean(part)).join("\n\n");
  }

  private async collectCodePatch(
    run: RunRecord,
    prepared: PreparedRuntimeContext | null,
    proposalStatus: "pending" | "staged" = "pending",
  ): Promise<{ item: RunMaterializationItemSummary; errors: string[] } | null> {
    const codePatchCollector = prepared?.execution_port?.codePatchCollector;
    if (
      prepared?.sandbox_kind !== "worktree" ||
      !prepared.sandbox_cwd ||
      !codePatchCollector
    ) {
      return null;
    }
    return codePatchCollector.collect({
      run,
      worktreePath: prepared.sandbox_cwd,
      baseCommitSha: prepared.base_commit_sha,
      proposalStatus,
    });
  }

  private async invokeAdapter(
    run: AgentRunRecord,
    input: RunExecutionInput,
  ): Promise<RunAdapterResultEnvelope> {
    // No default time limit: execution ends on completion, explicit stop, or
    // runtime/transport failure. A limit someone explicitly set (the Run
    // contract's `max_duration_seconds`, a dispatch's `timeout_ms`) is
    // enforced for every adapter family. AgentVersion `max_run_time_seconds`
    // stays legacy metadata.
    //
    // A stop can land while the adapter is still preparing the dispatch, with
    // no process registered for it to reach; the invocation's own cancel
    // signal is what keeps that dispatch from launching afterwards.
    const invocation = this.adapters.processRegistry?.openInvocation?.(run.id);
    const started=Date.now(),limit=explicitRunTimeLimit(run.contract_snapshot_json,input.timeout_ms);
    let deferred=false;
    const cancellable:RunExecutionInput={...input,cancel_signal:invocation?.signal,
      workspace_reply_sink:input.workspace_reply_sink?(finish)=>{
        deferred=true;
        input.workspace_reply_sink!(async gate=>{
          if(!limit)return finish(gate);
          const remaining=Math.max(1,limit.ms-(Date.now()-started));
          return invokeWithinTimeLimit({run,limit:{...limit,ms:remaining,seconds:Math.max(1,Math.ceil(remaining/1000))},invoke:deadline=>finish({...gate,deadline_signal:deadline}),stop:()=>this.executionControl.stop(run)});
        },()=>invocation?.close());
      }:undefined};
    try {
      if (!limit) return await this.invokeAdapterUnbounded(run, cancellable);
      return await invokeWithinTimeLimit({
        run,limit,
        invoke: (deadline) => this.invokeAdapterUnbounded(run, { ...cancellable, deadline_signal: deadline }),
        stop: () => this.executionControl.stop(run),
      });
    } finally {
      if(!deferred)invocation?.close();
    }
  }

  private async invokeAdapterUnbounded(
    run: AgentRunRecord,
    input: RunExecutionInput,
  ): Promise<RunAdapterResultEnvelope> {
    const spec = getRuntimeAdapterSpec(run.runtime_key);
    if (!spec) {
      return adapterFailureEnvelope(
        run,
        "runtime_adapter_not_implemented",
        `Runtime adapter '${run.runtime_key ?? "unknown"}' is not registered.`,
      );
    }
    // `hostId`, not merely a port: the server port has none, and a CLI run that
    // resolved to it is one with nowhere to execute — the registry entry below
    // says so rather than this reaching a daemon that does not exist.
    if (input.execution_port?.hostId && dispatchesToHostDaemon(run.runtime_key)) {
      const threadId = run.host_task_thread_id;
      const threadEvents = threadId && this.config.databaseUrl
        ? new PgHostThreadEventRepository(getDbPool(this.config.databaseUrl))
        : null;
      return executeRemoteHostCliAdapter(
        {
          run,
          prompt: input.prompt ?? null,
          model: input.model ?? null,
          resume_session_id: stringConfigValue(input.adapter_config?.remote_resume_session_id),
          adapter_config: input.adapter_config,
          invocation_delivery: input.invocation_delivery,
          deadline_signal: input.deadline_signal,
          cancel_signal: input.cancel_signal,
          runtime_event_sink: input.runtime_event_sink,
          workspace_reply_sink:input.workspace_reply_sink,
          // Persisted as frames arrive, not batched. The thread's live read model.
          // Serialized per run (see createSerializedThreadEventSink) since stdout
          // and stderr chunks can arrive back-to-back through un-awaited
          // callbacks.
          usage_checkpoint_sink: this.config.databaseUrl && input.run_attempt_number && run.runtime_key === "claude_code"
            ? usageCheckpointSink(getDbPool(this.config.databaseUrl), {
                spaceId: run.space_id, runId: run.id, number: input.run_attempt_number,
              }) : undefined,
          session_checkpoint_sink: this.config.databaseUrl && input.run_attempt_number && threadId
            ? sessionCheckpointSink(getDbPool(this.config.databaseUrl), {
                spaceId: run.space_id, runId: run.id, number: input.run_attempt_number,
              }) : undefined,
          thread_event_sink: threadEvents
            ? createSerializedThreadEventSink(threadEvents, threadId!, run.id, input.run_attempt_number ?? null)
            : undefined,
          // A question about a PDF has no thread, and what it says live is kept nowhere.
          text_delta_sink: readerQuestionOf(run) ? input.text_delta_sink : undefined,
          process_registry: this.adapters.processRegistry,
          workspace: input.execution_port.workspace,
          workspace_access: input.execution_port.workspaceAccess,
          workspace_scopes: input.workspace_scopes,
          // Only the built-in host is capped: bubblewrap has no cgroups, so
          // the container's own limits and this count are all there is. A
          // paired machine is its owner's to size.
          workspace_relative_path: input.execution_port.workspaceRelativePath ?? null,
          max_concurrent_runs: input.execution_port.hostKind === "server"
            ? this.config.builtinHostMaxConcurrentRuns
            : null,
        },
        input.execution_port.hostId!,
        input.execution_port.workspaceLocationId ?? null,
        // The daemon adapter resolves this run's model backend itself; the
        // authorized Runtime Context Delivery was already prepared above.
        { config: this.config, policyEnforcer: this.adapters.policyEnforcer, ...this.adapters.hostCli },
      );
    }
    return RUNTIME_EXECUTORS[spec.executor_family](this.config, run, input, this.adapters);
  }

  private async appendMaterializationEvents(
    run: RunRecord,
    items: RunMaterializationItemSummary[],
  ): Promise<void> {
    for (const item of items) {
      if (item.kind === "artifact") {
        await this.appendRunEventBestEffort({
          run_id: run.id,
          space_id: run.space_id,
          event_type: "artifact_ingested",
          status: materializationEventStatus(item),
          artifact_id: item.artifact_id ?? null,
          project_folder_id: run.project_folder_id,
          error_code: item.error_code ?? null,
          error_message: item.error_message ?? null,
          metadata_json: {
            source: "adapter_output",
            ...recordValue(item.metadata_json),
          },
        });
      } else if (item.kind === "code_patch") {
        await this.appendRunEventBestEffort({
          run_id: run.id,
          space_id: run.space_id,
          event_type: "patch_collected",
          status: materializationEventStatus(item),
          proposal_id: item.proposal_id ?? null,
          project_folder_id: run.project_folder_id,
          error_code: item.error_code ?? null,
          error_message: item.error_message ?? null,
          metadata_json: {
            source: "worktree",
            ...recordValue(item.metadata_json),
          },
        });
        if (item.proposal_id) {
          await this.appendRunEventBestEffort({
            run_id: run.id,
            space_id: run.space_id,
            event_type: "proposal_created",
            status: materializationEventStatus(item),
            proposal_id: item.proposal_id,
            project_folder_id: run.project_folder_id,
            error_code: item.error_code ?? null,
            error_message: item.error_message ?? null,
            metadata_json: {
              source: "worktree",
              kind: item.kind,
              ...recordValue(item.metadata_json),
            },
          });
        }
      } else if (item.kind === "proposal") {
        await this.appendRunEventBestEffort({
          run_id: run.id,
          space_id: run.space_id,
          event_type: "proposal_created",
          status: materializationEventStatus(item),
          proposal_id: item.proposal_id ?? null,
          project_folder_id: run.project_folder_id,
          error_code: item.error_code ?? null,
          error_message: item.error_message ?? null,
          metadata_json: {
            source: "adapter_output",
            kind: item.kind,
            ...recordValue(item.metadata_json),
          },
        });
      } else if (item.kind === "delegation") {
        const metadata = recordValue(item.metadata_json);
        if (metadata.service_event_written === true) continue;
        await this.appendRunEventBestEffort({
          run_id: run.id,
          space_id: run.space_id,
          event_type: "delegation_requested",
          status: materializationEventStatus(item),
          project_folder_id: run.project_folder_id,
          error_code: item.error_code ?? null,
          error_message: item.error_message ?? null,
          summary: "Runtime delegation materialization failed",
          metadata_json: {
            source: "adapter_output",
            kind: item.kind,
            ...metadata,
          },
        });
      } else {
        await this.appendRunEventBestEffort({
          run_id: run.id,
          space_id: run.space_id,
          event_type: "artifact_ingested",
          status: materializationEventStatus(item),
          project_folder_id: run.project_folder_id,
          error_code: item.error_code ?? null,
          error_message: item.error_message ?? null,
          summary: "Output activity materialization failed",
          metadata_json: {
            kind: item.kind,
            source: "adapter_output",
            ...recordValue(item.metadata_json),
          },
        });
      }
    }
  }

  private async appendFinalizationEvent(
    run: RunRecord,
    item: RunMaterializationItemSummary,
  ): Promise<void> {
    await this.appendRunEventBestEffort({
      run_id: run.id,
      space_id: run.space_id,
      event_type: "run_finalized",
      status: materializationEventStatus(item),
      error_code: item.error_code ?? null,
      error_message: item.error_message ?? null,
      summary: item.status === "succeeded" ? "Run finalized." : "Run finalization failed.",
      metadata_json: recordValue(item.metadata_json),
    });
  }

  private async createRunStepBestEffort(input: RunStepInput): Promise<RunStepRecord | null> {
    try {
      return await this.repository.createRunStep(input);
    } catch {
      return null;
    }
  }

  private async updateRunStepStatusBestEffort(
    input: Parameters<RunExecutionRepositoryPort["updateRunStepStatus"]>[0],
  ): Promise<boolean> {
    try {
      return await this.repository.updateRunStepStatus(input);
    } catch {
      return false;
    }
  }

  /**
   * After verification, commit a host Task Run's change onto its Task branch
   * and remove its worktree (ADR 0016 §11) — for every Run dispatched to a
   * Task worktree, not only one whose `complete` said where it ran: a Run
   * given up on a timeout or a lost host never sends one, and its work is
   * still the Agent's. The daemon answers a Run that never ran there with
   * neither branch nor commit, which records nothing, and one whose process
   * still holds the Task with `task_busy`, which is retried. A failed settle
   * is recorded on the Run and as a warning, never a Run failure.
   */
  private async settleTaskRunBestEffort(
    running: RunRecord,
    run: RunRecord,
    port: HostExecutionPort | null | undefined,
    adapterResult: RunAdapterResultEnvelope,
    terminalStatus: "succeeded" | "failed" | "degraded" | "cancelled" | "orphaned",
  ): Promise<TaskBranchRecord | null> {
    if(recordValue(run.contract_snapshot_json).workspace_integration_id)return null;
    if(recordValue(adapterResult.metadata_json).execution_workspace && this.config.databaseUrl){
      await checkpointWorkspaceRun(getDbPool(this.config.databaseUrl),running.id,running.space_id,undefined,this.config.workspaceRoot).catch(error=>this.appendRunEventBestEffort({run_id:running.id,space_id:running.space_id,event_type:'warning',status:'warning',summary:'Workspace checkpoint is pending durable retry',error_message:String(error)}));
      return null;
    }
    const settler = this.adapters.taskRunSettler;
    const taskId = executionTaskId(run);
    const target = verificationTarget(port, run);
    const workspace = taskWorkspaceFor(target?.workspace);
    // A merge's conflict-resolution Run leaves its work to the merge.
    if (!settler || !taskId || !target || !workspace || taskMergeIdOf(run)) return null;
    let record: TaskBranchRecord;
    try {
      record = await settler.settle({
        run,
        taskId,
        hostId: target.host_id,
        workspace,
        outcome: terminalStatus,
        summary: adapterResult.output_text ?? "",
      });
    } catch (error) {
      record = { branch: null, commit: null, error: error instanceof Error ? error.message : "task_run_settle_failed" };
    }
    // Nothing ran in the Task worktree (the Location is not a git checkout).
    if (!record.branch && !record.commit && !record.error) return null;
    if (record.error) {
      await this.appendRunEventBestEffort({
        run_id: running.id,
        space_id: running.space_id,
        event_type: "warning",
        status: "warning",
        summary: record.retrying
          ? "The Run's host did not answer its Task branch commit; it is retried when the host is back."
          : "The Run's change could not be committed to its Task branch; it stays in the Task worktree for the next Run.",
        error_code: "task_run_settle_failed",
        error_message: record.error,
        project_folder_id: running.project_folder_id,
        metadata_json: { event_code: "task_run_settle_failed", task_id: taskId },
      });
    }
    return record;
  }

  private async appendRunEventBestEffort(input: RunEventInput): Promise<void> {
    try {
      await this.repository.appendRunEvent(input);
    } catch {
      return;
    }
  }

  private async appendRuntimeSemanticEvents(
    run: RunRecord,
    adapterResult: RunAdapterResultEnvelope,
  ): Promise<void> {
    for (const event of runtimeSemanticEvents(adapterResult)) {
      await this.appendRuntimeSemanticEvent(run, event);
    }
  }

  private async recordLocalCliUsage(
    run: RunRecord,
    adapterResult: RunAdapterResultEnvelope,
    executionIdentity: string,
    attemptNumber: number | null,
  ): Promise<void> {
    if (
      !this.usageRecorder
      || adapterResult.adapter_kind !== "local_cli"
    ) {
      return;
    }
    const metadata = recordValue(adapterResult.metadata_json);
    const auditRefs = recordValue(metadata.runtime_context_audit_refs);
    const usageSourceId = stringConfigValue(auditRefs.usage_source_id);
    // Provider-backed CLI runs are metered at the provider proxy; recording
    // the CLI envelope as well would double count the same generation. What
    // decides that is what the adapter *actually bound to*, which only the
    // adapter knows: the Run row is rewritten mid-execution by
    // `recordRemoteRunBackend`, so a host-default binding resolved at launch
    // is absent from any pre-dispatch copy of the row, and a conversation Run
    // that unbinds leaves a stale provider stamped on it. Reading either would
    // double-count one case and lose the other.
    if (stringConfigValue(metadata.bound_model_provider_id)) return;
    const observations = adapterResult.model_usage?.length
      ? adapterResult.model_usage
      : adapterResult.usage
        ? [{
            model: stringConfigValue(metadata.runtime_provider_model),
            usage: adapterResult.usage,
          }]
        : [];
    for (const [index, observation] of observations.entries()) {
      const usage = observation.usage;
      const details: Record<string, number> = {};
      if (usage.input_tokens !== undefined) details.input = usage.input_tokens;
      if (usage.output_tokens !== undefined) details.output = usage.output_tokens;
      if (usage.total_tokens !== undefined) details.total = usage.total_tokens;
      if (usage.cache_creation_input_tokens !== undefined) {
        details.input_cache_creation = usage.cache_creation_input_tokens;
      }
      if (usage.cache_creation_1h_input_tokens !== undefined) {
        details.input_cache_creation_1h = usage.cache_creation_1h_input_tokens;
      }
      if (usage.cache_read_input_tokens !== undefined) {
        details.input_cache_read = usage.cache_read_input_tokens;
      }
      if (usage.reasoning_tokens !== undefined) {
        details.output_reasoning = usage.reasoning_tokens;
      }
      await this.usageRecorder({
        space_id: run.space_id,
        event_type: "llm.generation",
        source_type: "local_run",
        source_resource_type: "run",
        source_resource_id: run.id,
        execution_channel: "local_cli",
        runtime_key: adapterResult.runtime_key,
        // Which copy ran it, as the host names it (`own` / `managed:<version>`).
        runtime_tool_version: stringConfigValue(recordValue(metadata.acp).version)
          ?? stringConfigValue(metadata.runtime_installation),
        vendor: cliVendor(adapterResult.runtime_key),
        model: observation.model,
        run_id: run.id,
        root_run_id: run.root_run_id ?? null,
        parent_run_id: run.parent_run_id ?? null,
        run_group_id: run.run_group_id ?? null,
        session_id: run.session_id,
        external_session_id: stringConfigValue(metadata.external_session_id),
        agent_id: run.agent_id,
        project_id: run.project_id,
        project_folder_id: run.project_folder_id,
        trigger_origin: run.trigger_origin,
        occurred_at: adapterResult.completed_at ?? new Date().toISOString(),
        usage_details: details,
        usage_accuracy: "provider_reported",
        dedupe_confidence: "high",
        idempotency_key: usageSourceId
          ? `${usageSourceId}:${index}`
          : `local-cli:${executionIdentity}:${index}`,
        metadata: {
          ...(usageSourceId ? { runtime_context_audit_refs: auditRefs } : {}),
          cli_usage: recordValue(metadata.cli_usage),
          acp: recordValue(metadata.acp),
          runtime_installation: stringConfigValue(metadata.runtime_installation),
          runtime_native_version: stringConfigValue(metadata.runtime_native_version),
        },
        dimensions: {
          runtime_profile_id: run.runtime_profile_id ?? null,
          run_attempt_id: executionIdentity,
          ...(attemptNumber !== null ? { run_attempt_number: attemptNumber, execution_phase: attemptNumber > 1 ? "retry" : "initial" } : {}),
          run_outcome: adapterResult.success ? "succeeded" : "failed",
          run_purpose: isHandoffTurn(run)
            ? "handoff" : run.delegation_id ? "delegation" : "task",
          resumed_session: recordValue(metadata.cli_usage).resumed_session,
          ...(usageSourceId
            ? {
                delivery_id: stringConfigValue(auditRefs.delivery_id),
                invocation_snapshot_id: stringConfigValue(auditRefs.invocation_snapshot_id),
                execution_control_snapshot_id: stringConfigValue(auditRefs.execution_control_snapshot_id),
                usage_source_id: usageSourceId,
              }
            : {}),
        },
      });
    }
  }

  /**
   * Governed tools the Run was granted but could not use.
   *
   * An ACP Run keeps going when one of Rainver's own tools refuses or fails:
   * the call answers `ok: false` and the model writes an answer without it. A
   * terminal `succeeded` would then be indistinguishable from an answer
   * produced *with* the tool, which matters most exactly when nobody is reading
   * the Run — the Always-on gate in `tasks/deferred-register.md` names this
   * evidence as a precondition and no change may remove it.
   *
   * The dispatcher already records every governed call as an `action_completed`
   * Run event and marks a refusal `failed` (`systemActions/systemActionDispatcher.ts`),
   * so that row is the evidence; only the latest attempt counts, because a
   * retry that went through cleanly is not a degraded answer. Vendor-internal
   * tool failures are deliberately not read here: a runtime's own grep missing
   * is its business, not a statement about Rainver's surface.
   */
  private async governedToolDegradation(
    run: RunRecord,
    recoveredWorkspaceOperation=false,
  ): Promise<{ tool_names: string[]; error_codes: string[] } | null> {
    const listRunEvents = this.repository.listRunEvents?.bind(this.repository);
    if (!listRunEvents) return null;
    let events;
    try {
      events = await listRunEvents(run.space_id, run.id);
    } catch {
      return null;
    }
    const latestAttempt = events.reduce((highest, event) => Math.max(highest, event.attempt_number ?? 0), 0);
    const refused = events.filter((event) =>
      event.event_type === "action_completed"
      && event.status === "failed"
      && (event.attempt_number ?? 0) === latestAttempt
      // Revision/input mistakes (a stale revision, a bad input, a change set
      // id this Run cannot see) are ordinary Agent recovery only after the
      // same native session actually completed the requested workspace effect.
      // Permission denials and unrelated failures remain governance failures.
      && !(recoveredWorkspaceOperation
        && ['workspace.change.get','workspace.change.complete','workspace.integration.retry','workspace.integration.verification.configure'].includes(String(recordValue(event.metadata_json).action_id))
        && ['operation_conflict','operation_invalid_input','operation_not_found'].includes(String(event.error_code??recordValue(event.metadata_json).error_code)))
      // A history call that gave up at its bounds was refused nothing; it answered a retryable 503 (`HistoryBusy`).
      && !(BOUNDED_HISTORY_TOOLS.has(String(recordValue(event.metadata_json).action_id))
        && String(event.error_code??recordValue(event.metadata_json).error_code)==='operation_temporarily_unavailable'));
    if (refused.length === 0) return null;
    const unique = (values: unknown[]): string[] =>
      [...new Set(values.filter((value): value is string => typeof value === "string" && value.length > 0))];
    return {
      tool_names: unique(refused.map((event) => recordValue(event.metadata_json).action_id)),
      error_codes: unique(refused.map((event) =>
        event.error_code ?? recordValue(event.metadata_json).error_code)),
    };
  }

  /**
   * Keep the session an attempt was in when it was interrupted, for the
   * attempt the Supervisor may queue behind it (`runInterruption.ts`). Losing
   * the record costs that attempt its session, not the Run: it then starts a
   * fresh one.
   */
  private async recordInterruptedSessionBestEffort(run: RunRecord, reason: InterruptionReason, from: {
    session_id: string | null; launch_id: string | null; context_window: unknown;
  }): Promise<void> {
    if (!from.session_id || !run.host_task_thread_id) return;
    const { used, size } = recordValue(from.context_window);
    try {
      await this.repository.recordParkedHostThreadSession?.({
        run_id: run.id,
        space_id: run.space_id,
        vendor_session_id: from.session_id,
        launch_id: from.launch_id,
        interrupted: { reason, context_window: typeof used === "number" && typeof size === "number" ? { used, size } : null },
      });
    } catch (error) {
      console.warn(`[runs] interrupted session not recorded for ${run.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async recordLocalCliUsageBestEffort(
    run: RunRecord,
    adapterResult: RunAdapterResultEnvelope,
    executionIdentity: string,
    attemptNumber: number | null,
  ): Promise<boolean> {
    await this.mergeRunSubscriptionQuotaBestEffort(run, adapterResult);
    await this.recordEgressRefusalsBestEffort(run, adapterResult);
    try {
      await this.recordLocalCliUsage(run, adapterResult, executionIdentity, attemptNumber);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * What the host's egress proxy refused this Run, as a Run event.
   *
   * Only the refusals: an allowed request is the ordinary case and a Run that
   * fetches a hundred URLs would bury its own history. A refusal is the thing
   * nobody can otherwise explain — the CLI saw a 403 from a proxy it did not
   * choose, and the reason lives on the host.
   */
  private async recordEgressRefusalsBestEffort(
    run: RunRecord,
    adapterResult: RunAdapterResultEnvelope,
  ): Promise<void> {
    const entries = recordValue(adapterResult.metadata_json).egress;
    if (!Array.isArray(entries)) return;
    const refusals = entries
      .filter((entry): entry is Record<string, unknown> => recordValue(entry).allowed === false)
      .slice(0, 20);
    if (refusals.length === 0) return;
    // Only what the proxy refused reaches here: the daemon records a transport
    // failure on an already-open tunnel as a destroyed socket rather than a
    // decision, so an ordinary connection reset does not raise this warning.
    const first = refusals[0]!;
    await this.appendRunEventBestEffort({
      run_id: run.id,
      space_id: run.space_id,
      event_type: "egress_refused",
      status: "warning",
      step_id: null,
      summary: refusals.length === 1
        ? `Network request refused: ${stringConfigValue(first.host) ?? "unknown host"}`
        : `${refusals.length} network requests refused, first: ${stringConfigValue(first.host) ?? "unknown host"}`,
      project_folder_id: run.project_folder_id,
      metadata_json: { refusals },
    });
  }

  /**
   * A live rate-limit reading a Run carried back, folded into the host's quota
   * cache (ADR 0016 §7). Fresher than the scheduled probe and free, so the
   * host card is current between probes without asking the vendor again.
   */
  private async mergeRunSubscriptionQuotaBestEffort(
    run: RunRecord,
    adapterResult: RunAdapterResultEnvelope,
  ): Promise<void> {
    if (!this.config.databaseUrl) return;
    const quota = recordValue(recordValue(adapterResult.metadata_json).subscription_quota);
    const snapshot = recordValue(run.runtime_profile_snapshot_json);
    const hostId = stringConfigValue(snapshot.execution_host_id);
    const installation = stringConfigValue(snapshot.runtime_installation);
    if (hostId && installation && adapterResult.error_code === RUNTIME_ACCOUNT_VERIFICATION_REQUIRED) {
      // The Host reads the vendor's link; from then on automatic choice leaves this account out. The Run does not wait.
      void refreshHostUsage(getDbPool(this.config.databaseUrl), hostId, adapterResult.runtime_key, installation).catch(() => undefined);
      return;
    }
    const rateLimitType = stringConfigValue(quota.rate_limit_type);
    if (!hostId || !installation || !rateLimitType
      || typeof quota.utilization !== "number" || typeof quota.resets_at !== "number") {
      return;
    }
    try {
      await mergeRunQuota(getDbPool(this.config.databaseUrl!), {
        hostId,
        runtimeKey: adapterResult.runtime_key,
        installation,
        quota: { rate_limit_type: rateLimitType, utilization: quota.utilization, resets_at: quota.resets_at },
      });
    } catch {
      // A stale quota panel is not worth failing a finished Run over.
    }
  }

  private async publishPendingCancellation(run: RunRecord, completedAt: string): Promise<RunRecord | null> {
    const current = await this.repository.getRun(run.space_id, run.id);
    if (current?.status !== "cancelling") return null;
    return this.repository.publishRunTerminal({
      run_id: run.id,
      space_id: run.space_id,
      status: "cancelled",
      output_text: "",
      output_json: canonicalRunOutput({
        success: false,
        outputText: "",
        outputJson: { error_code: "run_cancelled" },
      }),
      error_json: {
        error_code: "run_cancelled",
        error_text: "Run cancellation won the terminal publication race.",
      },
      exit_code: 1,
      completed_at: completedAt,
    });
  }

  private async appendRuntimeSemanticEvent(
    run: RunRecord,
    event: RuntimeSemanticEvent,
    attemptNumber: number | null = null,
  ): Promise<void> {
    const critical = /^(policy_checked|tool_call_|approval_)/.test(event.type);
    let canonical: unknown = null;
    try {
      canonical = await this.repository.appendRunEvent({
      run_id: run.id,
      space_id: run.space_id,
      attempt_number: attemptNumber,
      event_type: event.type,
      status: semanticEventStatus(event),
      summary: event.summary ?? null,
      project_folder_id: run.project_folder_id,
      metadata_json: {
        schema_version: event.schema_version,
        call_id: event.call_id ?? null,
        ...recordValue(event.metadata_json),
      },
      });
    } catch (error) {
      if (critical) throw error;
      try {
        await this.runtimeContextGateway?.recordRuntimeEventGap?.({
          invocation_id: run.id,
          event_type: event.type,
          canonical_ref: { type: "run", id: run.id },
          semantic_role: "reference_data",
          token_estimate: 0,
        }, error instanceof Error ? error.message : String(error));
      } catch {
        // A shared database outage can prevent both canonical and gap writes;
        // terminal reconciliation remains the final detector.
      }
      return;
    }
    const canonicalId = stringConfigValue(recordValue(canonical).id);
    if (!canonicalId || !this.runtimeContextGateway?.ingestRuntimeEvent) {
      if (critical && this.runtimeContextGateway && !this.runtimeContextGateway.ingestRuntimeEvent) {
        throw new Error("Critical runtime event capture is unavailable");
      }
      return;
    }
    try {
      await this.runtimeContextGateway.ingestRuntimeEvent({
        invocation_id: run.id,
        event_type: event.type,
        canonical_ref: { type: "run_event", id: canonicalId },
        semantic_role: "reference_data",
        token_estimate: Math.ceil((event.summary?.length ?? 0) / 4),
      });
    } catch (error) {
      if (critical) throw error;
    }
  }

  private async markDelegatedRunRunningBestEffort(run: RunRecord): Promise<void> {
    try {
      await this.delegationProjector?.markDelegatedRunRunning(run);
    } catch {
      return;
    }
  }

  private async markDelegatedRunTerminal(run: RunRecord): Promise<void> {
    if (!run.run_group_id) return;
    await this.delegationProjector?.markDelegatedRunTerminal(run);
  }

  async reconcileTerminalDelegation(run: RunRecord): Promise<void> {
    if (!isTerminalRunStatus(run.status)) return;
    await this.markDelegatedRunTerminal(run);
  }

}

function applyEffectiveWorkContextBindings(
  run: AgentRunRecord,
  bindings: EffectiveRunContextBindings | undefined,
): AgentRunRecord {
  if (!bindings) return run;
  return {
    ...run,
    project_id: bindings.projectId,
    project_folder_id: bindings.projectFolderId,
    ...(bindings.agentId ? { agent_id: bindings.agentId } : {}),
    ...(bindings.runtimeProfileId
      ? {
          requested_runtime_profile_id: bindings.runtimeProfileId,
          runtime_profile_selection_source: "explicit" as const,
        }
      : {}),
  };
}

function workContextSetupRef(
  value: Record<string, unknown>,
): { type: "work_context_setup"; id: string; version: string } | null {
  const id = typeof value.id === "string" ? value.id : null;
  const version = typeof value.version === "number" || typeof value.version === "string"
    ? String(value.version)
    : null;
  return id && version ? { type: "work_context_setup", id, version } : null;
}

function isChatTurnRun(run: RunRecord): boolean {
  return recordValue(recordValue(run.model_override_json).chat_turn).schema_version === "chat_turn.v1";
}

export function currentRuntimeContextInputRef(run: RunRecord): TurnContextRequest["current_message_ref"] {
  const chatTurn = recordValue(recordValue(run.model_override_json).chat_turn);
  const messageId = stringConfigValue(chatTurn.user_message_id);
  // A session handoff turn is not an answer to the message it precedes: its
  // input is its own request, or it would read — and could start acting on —
  // the person's turn it is only preparing the session for. A delegated child
  // inherits its parent's turn record so it can post into the same
  // conversation, but the person's message is the parent's input, not the
  // child's: the child answers its delegation instruction (its Run prompt),
  // or it would act as a second coordinator on the message its parent is
  // already answering.
  if (chatTurn.schema_version === "chat_turn.v1" && messageId && chatTurn.kind !== "handoff" && !run.delegation_id) {
    return { type: "message", id: messageId };
  }
  return { type: "run_request", id: run.id };
}

function resolvedRunModel(run: RunRecord, requested: string | null | undefined): string | null {
  const profile = recordValue(run.runtime_profile_snapshot_json);
  if (profile.backend_mode === "model_provider") {
    return stringConfigValue(profile.model_name);
  }
  return requested
    ?? stringConfigValue(recordValue(run.model_override_json).model);
}

/** Where a host Task Run executed, as its daemon reported (`complete.task_worktree`). */
function taskWorktreeOf(result: RunAdapterResultEnvelope): { branch: string; start_commit: string } | null {
  const value = recordValue(result.metadata_json).task_worktree;
  const record = recordValue(value);
  return typeof record.branch === "string" && typeof record.start_commit === "string"
    ? { branch: record.branch, start_commit: record.start_commit }
    : null;
}

function outputJsonWithRuntimeUsage(
  adapterResult: RunAdapterResultEnvelope,
): Record<string, unknown> {
  const output = recordValue(adapterResult.output_json);
  if (adapterResult.adapter_kind !== "local_cli" || (!adapterResult.usage && !adapterResult.model_usage?.length)) return output;
  const metadata = recordValue(adapterResult.metadata_json);
  output.runtime_usage = {
    runtime_key: adapterResult.runtime_key,
    external_session_id: stringConfigValue(metadata.external_session_id),
    usage: adapterResult.usage ?? null,
    model_usage: adapterResult.model_usage ?? [],
  };
  return output;
}

function verificationStatus(
  results: VerificationResultRecord[],
): "succeeded" | "failed" | "warning" | "skipped" {
  if (results.length === 0) return "skipped";
  if (results.some((result) => result.status === "failed" || result.status === "error")) return "failed";
  if (results.some((result) => result.status === "skipped")) return "warning";
  return "succeeded";
}

function runtimeSemanticEvents(
  result: RunAdapterResultEnvelope,
): RuntimeSemanticEvent[] {
  const events = (result as { runtime_events?: unknown }).runtime_events;
  return Array.isArray(events)
    ? events.filter((event): event is RuntimeSemanticEvent =>
        Boolean(event) &&
        typeof event === "object" &&
        (event as { schema_version?: unknown }).schema_version === "runtime_event.v1")
    : [];
}

function semanticEventStatus(
  event: RuntimeSemanticEvent,
): "pending" | "succeeded" | "failed" | "warning" {
  if (event.type === "approval_requested" || event.type === "tool_call_started") return "pending";
  if (event.type === "error" || event.type === "tool_call_failed") return "failed";
  if (event.type === "warning") return "warning";
  return "succeeded";
}

function stringConfigValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** A Room session-handoff turn (`agentGroups/sessionHandoff.ts`). */
function isHandoffTurn(run: Pick<RunRecord, "model_override_json">): boolean {
  return recordValue(recordValue(run.model_override_json).chat_turn).kind === "handoff";
}

function launchWorkspaceFromSnapshot(value: unknown): LaunchWorkspace | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.kind === "location" && typeof record.workspace_location_id === "string") {
    return { kind: "location", workspace_location_id: record.workspace_location_id };
  }
  const container = record.container;
  if (record.kind !== "managed" || typeof record.agent_id !== "string" || !container || typeof container !== "object" || Array.isArray(container)) return undefined;
  const c = container as Record<string, unknown>;
  if (c.kind === "direct" && typeof c.user_id === "string") {
    return { kind: "managed", agent_id: record.agent_id, container: { kind: "direct", user_id: c.user_id } };
  }
  if (c.kind === "conversation" && typeof c.conversation_id === "string") {
    return { kind: "managed", agent_id: record.agent_id, container: { kind: "conversation", conversation_id: c.conversation_id } };
  }
  return undefined;
}

function workspaceAccessFromSnapshot(
  value: unknown,
): Array<{ workspace_location_id: string; access_mode: "read" | "write" }> {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new RunPreparationError(
      "conversation_workspace_access_invalid",
      "The Conversation workspace access snapshot is invalid; refusing to dispatch.",
    );
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new RunPreparationError(
        "conversation_workspace_access_invalid",
        `The Conversation workspace access entry ${index} is invalid; refusing to dispatch.`,
      );
    }
    const candidate = entry as Record<string, unknown>;
    const workspaceLocationId = stringConfigValue(candidate.workspace_location_id);
    const accessMode = candidate.access_mode;
    if (!workspaceLocationId || (accessMode !== "read" && accessMode !== "write") || seen.has(workspaceLocationId)) {
      throw new RunPreparationError(
        "conversation_workspace_access_invalid",
        `The Conversation workspace access entry ${index} is invalid; refusing to dispatch.`,
      );
    }
    seen.add(workspaceLocationId);
    return {
      workspace_location_id: workspaceLocationId,
      access_mode: accessMode,
    };
  });
}

function cliVendor(runtimeKey: string): string {
  if (runtimeKey === "claude_code") return "anthropic";
  if (runtimeKey === "codex_cli") return "openai";
  return runtimeKey;
}

/**
 * `retrieval_intent` is the turn's retrieval query, not its instruction. A
 * managed run's prompt can be a whole rendered batch — Source screening sends
 * sixteen items in one prompt — and the protocol bounds the query. Truncate
 * into a query rather than rejecting the turn; the bound comes from the
 * protocol schema so the two cannot drift. Truncation is the fallback for
 * callers with nothing better — a caller that knows its real query passes
 * `retrieval_intent` and never reaches the slice.
 */
export async function retrievalIntentFor(prompt: string | null | undefined): Promise<string | null> {
  const trimmed = prompt?.trim();
  if (!trimmed) return null;
  if (trimmed.length <= RETRIEVAL_INTENT_MAX_CHARS) return trimmed;
  return trimmed.slice(0, RETRIEVAL_INTENT_MAX_CHARS).trim();
}
