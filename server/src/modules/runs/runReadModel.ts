import { runModelSelection } from "./runModelSelection.js";
import { getRuntimeAdapterSpec } from "../runtimeAdapters/index.js";
import { RUNTIME_PROFILE_MODEL_SOURCE } from "./remoteProviderBinding.js";
import type {
  ArtifactSummaryRecord,
  ModelProviderSummaryRecord,
  ProposalSummaryRecord,
  RunEventDetailRecord,
  RunEvaluationRecord,
  RunFinalizationRecord,
  RunAttemptRecord,
  RunRecord,
  RunStepDetailRecord,
  VisibleRunRecord,
} from "./repository.js";
import { domainRunAccessLevel } from "./repository.js";
import { bodyWithheld, type ContentAccessLevel } from "../access/contentAccessTypes.js";
import type { VerificationResultRecord } from "./verification/index.js";
import { INTERNAL_RUN_EVENT_METADATA } from "./internalEventMetadata.js";
import { publicAccountSelection } from "../agents/personalAccountSelector.js";

/**
 * A Run the caller has just created or acted on outside a visible read: its
 * owner gets the body, anyone else the summary. Fails closed for everyone
 * but the owner, like `bodyWithheld`.
 */
export function runViewFor(run: RunRecord, viewerUserId: string): VisibleRunRecord {
  return { ...run, effective_access_level: domainRunAccessLevel(run, run.owner_user_id === viewerUserId ? "full" : "summary") };
}

export function runToOut(
  run: VisibleRunRecord,
  provider: ModelProviderSummaryRecord | null = null,
  options: { executes_remotely?: boolean } = {},
): Record<string, unknown> {
  return {
    id: run.id,
    space_id: run.space_id,
    effective_access_level: run.effective_access_level,
    agent_id: run.agent_id,
    agent_version_id: run.agent_version_id,
    execution_kind: run.execution_kind,
    runtime_key: run.runtime_key ?? null,
    run_role: run.run_role ?? "execution",
    requested_runtime_profile_id: run.requested_runtime_profile_id ?? null,
    selected_runtime_profile_id: run.runtime_profile_id ?? null,
    runtime_profile_selection_source: run.runtime_profile_selection_source ?? null,
    project_folder_id: run.project_folder_id ?? null,
    workspace_location_id: run.workspace_location_id ?? null,
    trust_mode: run.trust_mode ?? null,
    host_task_thread_id: run.host_task_thread_id ?? null,
    session_id: run.session_id ?? null,
    parent_run_id: run.parent_run_id ?? null,
    root_run_id: run.root_run_id ?? null,
    run_group_id: run.run_group_id ?? null,
    delegation_id: run.delegation_id ?? null,
    instructed_by_user_id: run.instructed_by_user_id ?? null,
    instructed_by_agent_id: run.instructed_by_agent_id ?? null,
    run_type: run.run_type ?? "agent",
    trigger_origin: run.trigger_origin,
    status: run.status,
    mode: run.mode,
    // Canonical input remains in its owning Message/Run records. Normal Run
    // reads expose references and safe Invocation Snapshot metadata, never the
    // raw task or rendered context body.
    prompt: null,
    instruction: null,
    scheduled_at: run.scheduled_at ?? null,
    started_at: run.started_at ?? null,
    ended_at: run.ended_at ?? null,
    created_at: run.created_at ?? null,
    updated_at: run.updated_at ?? null,
    // A failure's text can quote what the Run produced, like its attempts'
    // error detail; a summary viewer still sees the status.
    error_message: bodyWithheld(run.effective_access_level) ? null : run.error_message ?? null,
    error_json: bodyWithheld(run.effective_access_level) ? null : run.error_json ?? null,
    output_json: bodyWithheld(run.effective_access_level) ? null : run.output_json ?? null,
    usage: runUsageToOut(run.usage),
    selected_runtime_key: run.runtime_key ?? null,
    capability_id: run.capability_id ?? null,
    capabilities_json: Array.isArray(run.capabilities_json) ? run.capabilities_json : [],
    selected_model_provider_id: run.model_provider_id ?? null,
    resolved_model: buildResolvedModel(run, provider, options),
    model_selection: runModelSelection(run.model_override_json, run.status),
    required_sandbox_level: run.required_sandbox_level,
    owner_user_id: run.owner_user_id ?? null,
    visibility: run.visibility ?? "space_shared",
    access_level: run.access_level ?? "full",
    project_id: run.project_id ?? null,
    contract_snapshot_json: contractSnapshotToOut(run),
    workflow_version_id: run.workflow_version_id ?? null,
    active_route_decision_id: run.route_decision_id ?? null,
  };
}

/**
 * Contract fields that carry what the Run was given rather than how it was
 * bounded: the workflow input, upstream nodes' outputs, the Task's done
 * definition and acceptance criteria, and attachment locators. `/io` withholds
 * the input assembled from them from a summary viewer, so the contract does
 * too; budget, source and policy metadata stay.
 */
const CONTRACT_BODY_FIELDS = [
  "workflow_input_json",
  "upstream_inputs_json",
  "attachment_manifest_json",
  "definition_of_done",
  "acceptance_criteria_json",
] as const;

function contractSnapshotToOut(run: VisibleRunRecord): unknown {
  const contract = run.contract_snapshot_json ?? {};
  if (!bodyWithheld(run.effective_access_level)) return contract;
  if (typeof contract !== "object" || Array.isArray(contract)) return {};
  const withheld: Record<string, unknown> = { ...(contract as Record<string, unknown>) };
  for (const field of CONTRACT_BODY_FIELDS) {
    if (field in withheld) withheld[field] = null;
  }
  return withheld;
}

function runUsageToOut(usage: RunRecord["usage"]): Record<string, unknown> | null {
  if (!usage) return null;
  return {
    agent_run_count: numberOrNull(usage.agent_run_count) ?? 0,
    completed_agent_run_count: numberOrNull(usage.completed_agent_run_count) ?? 0,
    input_tokens: numberOrNull(usage.input_tokens),
    output_tokens: numberOrNull(usage.output_tokens),
    total_tokens: numberOrNull(usage.total_tokens),
    estimated_cost_usd: numberOrNull(usage.estimated_cost_usd),
    cost_known: numberOrNull(usage.estimated_cost_usd) !== null,
    model_names: usage.model_names ?? [],
  };
}

export function runStatusToOut(run: VisibleRunRecord): Record<string, unknown> {
  return {
    id: run.id,
    effective_access_level: run.effective_access_level,
    model_selection: runModelSelection(run.model_override_json, run.status),
    status: run.status,
    mode: run.mode,
    run_type: run.run_type ?? "agent",
    execution_kind: run.execution_kind,
    runtime_key: run.runtime_key ?? null,
    trigger_origin: run.trigger_origin,
    started_at: run.started_at ?? null,
    ended_at: run.ended_at ?? null,
    error_message: bodyWithheld(run.effective_access_level) ? null : run.error_message ?? null,
  };
}

/**
 * The Run-detail records below restate what a Run produced: its output,
 * evidence and failure text. A summary-level viewer keeps statuses, outcomes
 * and times, and is withheld those fields, as `/io` withholds the output.
 */
export function runEvaluationToOut(row: RunEvaluationRecord, level: ContentAccessLevel): Record<string, unknown> {
  const withheld = bodyWithheld(level);
  return {
    id: row.id,
    space_id: row.space_id,
    run_id: row.run_id,
    evaluator_type: row.evaluator_type,
    evaluator_version: row.evaluator_version,
    outcome_status: row.outcome_status,
    failure_layer: row.failure_layer,
    failure_reason_code: row.failure_reason_code,
    trajectory_status: row.trajectory_status,
    evidence_json: withheld ? null : row.evidence_json ?? null,
    rule_trace_json: withheld ? null : row.rule_trace_json ?? null,
    notes: withheld ? null : row.notes,
    evaluated_at: row.evaluated_at,
  };
}

export function verificationResultToOut(row: VerificationResultRecord, level: ContentAccessLevel): Record<string, unknown> {
  const withheld = bodyWithheld(level);
  return {
    id: row.id,
    space_id: row.space_id,
    run_id: row.run_id,
    attempt_number: row.attempt_number,
    verifier_type: row.verifier_type,
    verifier_version: row.verifier_version,
    status: row.status,
    summary: withheld ? null : row.summary,
    evidence_refs_json: withheld ? null : row.evidence_refs_json ?? null,
    details_json: withheld ? null : row.details_json ?? null,
    started_at: row.started_at,
    completed_at: row.completed_at,
    created_at: row.created_at,
  };
}

export function runFinalizationToOut(row: RunFinalizationRecord, level: ContentAccessLevel): Record<string, unknown> {
  const withheld = bodyWithheld(level);
  return {
    id: row.id,
    space_id: row.space_id,
    run_id: row.run_id,
    attempt_number: row.attempt_number,
    finalizer_version: row.finalizer_version,
    status: row.status,
    run_evaluation_id: row.run_evaluation_id,
    task_evaluation_id: row.task_evaluation_id,
    outcome_status: row.outcome_status,
    failure_layer: row.failure_layer,
    failure_reason_code: row.failure_reason_code,
    trajectory_status: row.trajectory_status,
    skipped_reasons_json: withheld ? null : row.skipped_reasons_json ?? null,
    error_json: withheld ? null : row.error_json ?? null,
    metadata_json: withheld ? null : row.metadata_json ?? null,
    finalized_at: row.finalized_at,
    created_at: row.created_at,
    settlement: runSettlementToOut(row),
  };
}

/**
 * Whether the Run's outcome reached the domain state it settles (its Task,
 * its Plan or Workflow node, its follow-ups), apart from whether the Agent
 * finished. A pending settlement names the reconciler it waits on and a
 * stable code — never the error text — and is resumed by the worker.
 */
function runSettlementToOut(row: RunFinalizationRecord): Record<string, unknown> {
  if (row.status !== "completed") return { status: "not_applicable", settled_at: null, attempts: row.settlement_attempts, reason_code: null };
  if (row.settled_at) return { status: "settled", settled_at: row.settled_at, attempts: row.settlement_attempts, reason_code: null };
  const settlement = row.settlement_json && typeof row.settlement_json === "object" ? row.settlement_json as Record<string, unknown> : {};
  const failure = settlement.last_failure && typeof settlement.last_failure === "object" ? settlement.last_failure as Record<string, unknown> : null;
  const reconciler = typeof failure?.key === "string" ? failure.key : null;
  return {
    status: "pending",
    settled_at: null,
    attempts: row.settlement_attempts,
    reason_code: reconciler ? `settlement_pending:${reconciler}` : "settlement_pending",
    next_attempt_at: typeof settlement.next_attempt_at === "string" ? settlement.next_attempt_at : null,
  };
}


export function runStepToOut(row: RunStepDetailRecord, level: ContentAccessLevel): Record<string, unknown> {
  const withheld = bodyWithheld(level);
  return {
    id: row.id,
    space_id: row.space_id,
    run_id: row.run_id,
    attempt_number: row.attempt_number,
    parent_step_id: row.parent_step_id,
    actor_id: row.actor_id,
    step_index: row.step_index,
    step_type: row.step_type,
    status: row.status,
    title: row.title,
    project_folder_id: row.project_folder_id,
    session_id: row.session_id,
    task_id: row.task_id,
    artifact_id: row.artifact_id,
    proposal_id: row.proposal_id,
    started_at: row.started_at,
    ended_at: row.ended_at,
    input_summary: withheld ? null : row.input_summary,
    output_summary: withheld ? null : row.output_summary,
    error_type: row.error_type,
    error_message: withheld ? null : row.error_message,
    metadata_json: withheld ? {} : row.metadata_json ?? {},
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

const INTERNAL: ReadonlySet<string> = new Set(INTERNAL_RUN_EVENT_METADATA);

/**
 * An event's metadata as a reader of its Run is served it: without its internal audit (`INTERNAL_RUN_EVENT_METADATA`),
 * and an account read's selector as a reader may see it (`publicAccountSelection`: no param its route does not name, no
 * credential-shaped name an older receipt kept).
 */
function publicEventMetadata(metadata: unknown): unknown {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return metadata ?? null;
  return Object.fromEntries(Object.entries(metadata).filter(([key]) => !INTERNAL.has(key)).map(([key, value]) =>
    [key, key === "account_read" ? publicAccountSelection(value) : value]));
}

export function runEventToOut(row: RunEventDetailRecord, level: ContentAccessLevel): Record<string, unknown> {
  const withheld = bodyWithheld(level);
  return {
    id: row.id,
    space_id: row.space_id,
    run_id: row.run_id,
    attempt_number: row.attempt_number,
    step_id: row.step_id,
    actor_id: row.actor_id,
    event_index: row.event_index,
    event_type: row.event_type,
    status: row.status,
    summary: withheld ? null : row.summary,
    error_code: row.error_code,
    error_message: withheld ? null : row.error_message,
    project_folder_id: row.project_folder_id,
    artifact_id: row.artifact_id,
    proposal_id: row.proposal_id,
    data_exposure_level: row.data_exposure_level,
    trust_level: row.trust_level,
    metadata_json: withheld ? null : publicEventMetadata(row.metadata_json),
    created_at: row.created_at,
  };
}

/** A retry attempt; its error detail is output-derived like the rest. */
export function runAttemptToOut(row: RunAttemptRecord, level: ContentAccessLevel): Record<string, unknown> {
  return { ...row, error_json: bodyWithheld(level) ? null : row.error_json ?? null };
}

/** A supervisor's retry decision; its metadata can carry the failure it read. */
export function runSupervisorDecisionToOut(row: Record<string, unknown>, level: ContentAccessLevel): Record<string, unknown> {
  return { ...row, metadata_json: bodyWithheld(level) ? null : row.metadata_json ?? null };
}

export function artifactSummaryToOut(row: ArtifactSummaryRecord): Record<string, unknown> {
  return {
    id: row.id,
    space_id: row.space_id,
    run_id: row.run_id,
    proposal_id: row.proposal_id,
    artifact_type: row.artifact_type,
    title: row.title,
    mime_type: row.mime_type,
    visibility: row.visibility,
    created_at: row.created_at,
  };
}

export function proposalSummaryToOut(
  row: ProposalSummaryRecord,
  now: Date = new Date(),
): Record<string, unknown> {
  return {
    id: row.id,
    space_id: row.space_id,
    proposal_type: row.proposal_type,
    status: row.status,
    title: row.title,
    visibility: row.visibility,
    created_at: row.created_at,
    preview: row.preview,
    urgency: row.urgency,
    review_deadline: row.review_deadline,
    expires_at: row.expires_at,
    expired: computeExpired(row.expires_at, row.status, now),
    created_by_run_id: row.created_by_run_id,
  };
}

export function runLineageToOut(run: RunRecord): Record<string, unknown> {
  return {
    id: run.id,
    space_id: run.space_id,
    agent_id: run.agent_id,
    agent_version_id: run.agent_version_id,
    parent_run_id: run.parent_run_id ?? null,
    status: run.status,
    run_type: run.run_type ?? "agent",
    trigger_origin: run.trigger_origin,
    mode: run.mode,
    created_at: run.created_at ?? null,
    started_at: run.started_at ?? null,
    ended_at: run.ended_at ?? null,
  };
}

function buildResolvedModel(
  run: RunRecord,
  provider: ModelProviderSummaryRecord | null,
  options: { executes_remotely?: boolean } = {},
): Record<string, unknown> {
  const override = recordValue(run.model_override_json);
  const source = normalizeSource(stringValue(override.source));
  const model = stringValue(override.model);
  const hasRecordedModel = Boolean(run.model_provider_id || model);
  const spec = run.execution_kind === "agent" ? getRuntimeAdapterSpec(run.runtime_key) : null;
  const behavior = run.execution_kind === "agent"
    ? spec?.model.model_config_behavior ?? "unknown"
    : "not_applicable";
  // For remote execution only a Profile-backed dispatch marker proves the
  // selected backend reached the runtime; a router candidate alone is not
  // evidence of consumption.
  //
  // Every Agent Run is handed to its Profile's Host daemon. ProviderTask Runs
  // have no Agent runtime identity and are completed by bounded provider
  // invocation. Remoteness is decided there rather than from `trust_mode`, which only the
  // thread-dispatch path writes, so an Automation, Room, Workflow or evolution
  // run has it null and still runs remotely. Resolving a Location needs a query, so every
  // read path that renders a Run passes `executes_remotely` — use
  // `resolveRunRemoteness` for that, which answers a whole page in one query
  // and skips runs with nothing recorded to qualify. `trust_mode` is only a
  // floor for a caller that has not been given the answer.
  const executesRemotely = options.executes_remotely ?? run.trust_mode === "trusted_host";
  const consumedByRuntime = !executesRemotely || source === RUNTIME_PROFILE_MODEL_SOURCE;
  const usedByAdapter = run.execution_kind === "agent"
    && behavior === "uses_model"
    && hasRecordedModel
    && consumedByRuntime;
  return {
    provider_id: run.model_provider_id ?? null,
    provider_name: provider?.name ?? null,
    provider_type: provider?.provider_type ?? null,
    model,
    source,
    used_by_adapter: usedByAdapter,
    adapter_model_support: run.execution_kind === "agent" ? behavior : "not_applicable",
    disclosure_note:
      run.execution_kind === "provider_task" || !hasRecordedModel || usedByAdapter
        ? null
        : consumedByRuntime
          ? "Recorded model configuration is not used by this runtime adapter."
          : "Recorded before this run executed. A run on a remote execution host resolves its own backend at launch, so this is what was chosen, not yet what ran.",
  };
}

function computeExpired(
  expiresAt: string | null,
  status: string,
  now: Date,
): boolean {
  if (status !== "pending" || !expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) && parsed < now.getTime();
}

function normalizeSource(value: string | null): string {
  return value === RUNTIME_PROFILE_MODEL_SOURCE ||
    value === "request" ||
    value === "runtime_profile" ||
    value === "agent_default" ||
    value === "runtime_default" ||
    value === "space_default"
    ? value
    : "none";
}

function recordValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function numberOrNull(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
