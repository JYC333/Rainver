import { ACP_RUNTIME_MANAGED_CATALOG_VERSION, ContextCaptureStatusSchema, ContextWindowAllocationsSchema, POLICY_ACTION_REGISTRY, POLICY_RISK_LEVEL_VALUES, READER_QUESTION_KINDS, RUN_EXECUTION_ERROR_CODES, RuntimeFailureEvidenceSchema, RuntimeFailurePhaseSchema, type InvocationSnapshotSafe } from "@rainver/protocol";
import { contentWithheldSql } from "../access/contentAccessSql.js";
import { WITHHELD_RUN_KINDS } from "../ontology/entities.js";
import type { Queryable } from "../routeUtils/common.js";
import { runFinalizationReconcilerRegistry } from "../runs/finalizationReconcilerRegistry.js";
import { listRuntimeAdapterSpecs } from "../runtimeAdapters/specs.js";
import { forgetChatText } from "../streaming/conversationDeltaBus.js";

/*
 * What stays of a question about a PDF when it is forgotten. This lists what survives, not what goes: a column or a
 * JSON key that is not named here, and so every one that is added later, is forgotten. Nothing stays that a model, a
 * Host or a person could have written, not even one word of it: what is named survives only as a number, a yes or no,
 * a time, an id of ours, or one of a few values that are named in code. No text is judged by how it looks.
 */

/** One of our ids. */
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** The hash that the server makes of the place that was asked about, on which an answer is saved after this. */
const HASH = /^[0-9a-f]{64}$/;
/** As JavaScript and as PostgreSQL write it. */
const TIME = /^\d{4}-\d\d-\d\d[T ][\d:.]+(Z|[+-][\d:]+)$/;
/** Only what is no text at all: a number, or yes or no. */
const PLAIN = true;
/** What a leaf may be beside that: an id, a hash, a time or one of these values. Of an object only these keys may stay, of a list each entry by itself. */
type Kept = typeof PLAIN | RegExp | readonly string[] | { readonly [key: string]: Kept };

interface Survives {
  /** Text columns in which the database itself takes only an id of ours (a foreign key) or one of a few states (a check). */
  held: string;
  /** Every other column that stays, by what it may hold. What it may not becomes empty. */
  judged: Readonly<Record<string, Kept>>;
}

const ids = (names: string, more: Record<string, Kept> = {}): Record<string, Kept> => ({ ...Object.fromEntries(names.split(" ").map((name) => [name, ID])), ...more });
const plain = (names: string, more: Record<string, Kept> = {}): Record<string, Kept> => ({ ...Object.fromEntries(names.split(" ").map((name) => [name, PLAIN])), ...more });
/** A list of which nothing stays, but which has to be a list. */
const EMPTY: Kept = [];
const RISK = POLICY_RISK_LEVEL_VALUES, RUN_STATUS = ["succeeded", "failed", "degraded", "cancelled", "orphaned"], VISIBILITY = ["private", "space_shared", "selected_users"];
const FAILED: string[] = [...RUN_EXECUTION_ERROR_CODES, "runtime_nonzero_exit", "tool_use_refused", "job_exhausted", "subscription_quota_exhausted", "runtime_auth_required", "provider_rate_limit", "adapter_runtime_error",
  "reader_question_refused", "reader_no_responder", "reader_model_withheld", "reader_source_withheld"];
const HARNESS = ["deterministic_harness"], HARNESS_VERSION = ["harness_eval.v1"], VERIFIER_VERSION = ["verification_engine.v1"], FINALIZER_VERSION = ["post_run_finalization.v1"];
const BUDGET = "max_attempts max_cost max_duration_seconds max_runs", BACKEND = ["runtime_native", "model_provider", "unknown"];
const WORKSPACE: Kept = ids("agent_id", { kind: ["managed"], container: ids("conversation_id", { kind: ["conversation"] }) });
/** The steps after a Run that are done: without them its settlement would run them again. */
const settled = (): string[] => ["host_thread", "automatic_model_handoff", "plan_graph", "workflow_graph", ...runFinalizationReconcilerRegistry.registeredKeys()];

/** Which runtimes and steps there are is asked when a question is forgotten: both are registered while the server starts. */
function survives(): Record<string, Survives> {
  const RUNTIME = listRuntimeAdapterSpecs().map((spec): string => spec.runtime_key);
  const INVOKED: Record<string, Kept> = { runtime_key: RUNTIME, adapter_kind: ["local_cli", "managed_api", "native"], exit_code: PLAIN, command_source: ["http", "job", "recovery", "internal"], execution_control_snapshot_id: ID };
  const FAILURE: Kept = {
    error_code: FAILED, runtime_key: RUNTIME, adapter_kind: INVOKED.adapter_kind!, exit_code: PLAIN,
    runtime_target: ids("host_id", { runtime_key: RUNTIME, backend_mode: BACKEND }),
    runtime_failure: { category: RuntimeFailureEvidenceSchema.shape.category.options, phase: RuntimeFailurePhaseSchema.options, rpc_code: PLAIN, resets_at: TIME, occurred_at: TIME },
  };
  return {
    runs: {
      held: "space_id agent_id agent_version_id execution_kind run_role requested_runtime_profile_id runtime_profile_id runtime_profile_selection_source project_folder_id trust_mode "
        + "host_task_thread_id session_id parent_run_id root_run_id run_group_id delegation_id cause_run_id instructed_by_user_id instructed_by_agent_id run_type trigger_origin status mode model_provider_id "
        + "required_sandbox_level owner_user_id visibility access_level source observability_level data_exposure_level trust_level externality_level project_id workflow_version_id",
      judged: ids("id workspace_location_id provider_task_control_id provider_task_delivery_id provider_task_snapshot_id route_decision_id", {
        runtime_key: RUNTIME, model_selection_mode: ["cli_default"], error_json: FAILURE, permission_snapshot_json: { tool_grants: EMPTY, scenario_tool_allowance: EMPTY },
        model_override_json: ids("route_decision_id", { route_source: ["deterministic_policy"], workspace: WORKSPACE }),
        runtime_profile_snapshot_json: ids("id execution_host_id model_provider_id workspace_location_id", { is_default: PLAIN, runtime_key: RUNTIME, backend_mode: BACKEND, workspace_mode: ["managed"], workspace: WORKSPACE }),
        context_taint_json: ids("input_owner_user_ids ordinary_owner_user_ids personal_memory_grant_ids non_instructing_owner_user_ids ordinary_source_owner_user_ids",
          plain("schema_version room_reply_baseline_only ordinary_source_owners_version", { narrowest_visibility: VISIBILITY })),
        contract_snapshot_json: ids("project_id project_folder_id", plain(BUDGET, {
          contract_version: ["run_contract.v1"], created_at: TIME, risk_level: RISK, workspace_access: ["read", "write"], source: ids("id", { kind: ["direct"] }), effective_budget: plain(BUDGET),
          route_hints_json: { owner_domain: ["reader"], stage: ["question"] },
          policy_context_json: { failure_policy: ["fail_fast"], managed_execution: WITHHELD_RUN_KINDS, credential_pre_authorized: PLAIN },
          workflow_input_json: { reader_question: ids("image_id agent_id runtime_profile_id", {
            about: Object.keys(READER_QUESTION_KINDS), kind: [...new Set(Object.values(READER_QUESTION_KINDS).flat())], place: HASH, pages: PLAIN, forgotten: PLAIN, document: ids("space_id version_id"),
          }) },
        })),
      }),
    },
    run_attempts: {
      held: "space_id run_id status",
      judged: {
        id: ID, launch_id: ID, error_code: FAILED, error_json: FAILURE, model_proof_json: { launch_id: ID, models: EMPTY },
        launch_isolation_json: ids("host_id launch_id", { host_kind: ["server", "remote"], sandbox_mode: ["read_only", "read_write"], egress_profile: ["none", "install", "default"], host_reset_generation: PLAIN }),
      },
    },
    run_steps: { held: "space_id run_id parent_step_id actor_id step_type status", judged: { id: ID, error_type: FAILED, metadata_json: INVOKED } },
    run_events: {
      held: "space_id run_id step_id actor_id event_type status data_exposure_level trust_level",
      judged: { id: ID, error_code: FAILED, metadata_json: { ...INVOKED, ...ids("run_evaluation_id run_finalization_id"), verifier_version: VERIFIER_VERSION, finalizer_version: FINALIZER_VERSION, failed_count: PLAIN, result_count: PLAIN } },
    },
    run_evaluations: { held: "space_id run_id outcome_status failure_layer trajectory_status", judged: { id: ID, evaluator_type: HARNESS, evaluator_version: HARNESS_VERSION, failure_reason_code: FAILED } },
    run_finalizations: {
      held: "space_id run_id status run_evaluation_id outcome_status failure_layer trajectory_status",
      judged: {
        id: ID, finalizer_version: FINALIZER_VERSION, failure_reason_code: FAILED, settlement_json: { completed: settled(), next_attempt_at: TIME },
        metadata_json: { attempt_number: PLAIN, finalizer_version: FINALIZER_VERSION },
      },
    },
    run_supervisor_decisions: { held: "space_id run_id attempt_id decision", judged: { id: ID, reason_code: FAILED } },
    verification_results: { held: "space_id run_id status", judged: { id: ID, verifier_version: VERIFIER_VERSION } },
    external_run_records: { held: "space_id run_id vendor observability_level data_exposure_level", judged: { id: ID, runtime_key: RUNTIME, status: RUN_STATUS } },
    route_decisions: {
      held: "space_id run_id",
      judged: ids("id selected_runtime_profile_id selected_model_provider_id fallback_chain_json", { status: ["selected", "no_route"], selected_runtime_key: RUNTIME }),
    },
    execution_control_snapshots: {
      held: "space_id run_id",
      judged: { id: ID, snapshot_json: ids("id agent_id space_id project_id project_folder_id work_context_scope_id", { version: PLAIN, created_at: TIME, actor: ids("user_id", { type: ["user"] }), work_context_setup_ref: ids("id") }) },
    },
    policy_decision_records: {
      held: "decision risk_level",
      judged: ids("id space_id actor_id resource_id policy_id run_id proposal_id", { actor_type: ["user", "run"], action: POLICY_ACTION_REGISTRY.map(({ action }) => action) }),
    },
    // What it cost stays: tokens, money, time, and the model that `forgetUsageNames` left.
    token_usage_events: {
      held: "space_id owner_user_id visibility access_level event_type source_type execution_channel subject_user_id provider_id provider_type provider_name_snapshot model run_id root_run_id parent_run_id session_id agent_id "
        + "project_id project_folder_id cost_accuracy total_tokens_source usage_accuracy dedupe_confidence import_batch_id idempotency_key",
      judged: ids("id instance_id reporting_instance_id origin_instance_id source_resource_id meter_subject_id run_group_id", {
        source_resource_type: ["run"], meter_subject_type: ["run", "user"], runtime_key: RUNTIME, vendor: ["anthropic", "openai", "other", ...RUNTIME], usage_schema: ["rainver_v1"], trigger_origin: ["manual"],
        usage_details_json: plain("input output input_cache_creation input_cache_creation_1h input_cache_read output_reasoning input_audio output_audio input_image output_image embedding_input total"),
        cost_details_json: plain("input output cacheRead cacheWrite total", { source: ["pi_ai_catalog"] }), metadata_json: plain("request_count_known"),
        dimensions_json: ids("runtime_profile_id run_attempt_id", plain("run_attempt_number resumed_session", { run_outcome: ["succeeded", "failed"], execution_phase: ["initial", "retry"], run_purpose: ["task"] })),
      }),
    },
    // Only the server names the type of a job, and which worker has it (`claimed_by`, see `reduce`).
    jobs: { held: "space_id user_id project_folder_id agent_id job_type status", judged: { id: ID, payload_json: ids("run_id"), result_json: ids("run_id", { status: RUN_STATUS, error_code: FAILED, forgotten: PLAIN }) } },
    job_events: { held: "job_id", judged: { id: ID, event_type: ["status_change", "warning", "error"] } },
  };
}

/** Types that say nothing. */
const SILENT = /^(timestamp|date|time|interval|smallint|integer|bigint|boolean|real|double|numeric)/;
interface Column { of: string; name: string; type: string; nullable: boolean }

const isKeys = (kept: Kept): kept is { readonly [key: string]: Kept } => typeof kept === "object" && !Array.isArray(kept) && !(kept instanceof RegExp);
function survivor(value: unknown, kept: Kept): unknown {
  if (Array.isArray(value)) return value.map((each) => survivor(each, kept)).filter((each) => each !== null);
  if (value !== null && typeof value === "object") {
    return isKeys(kept) ? Object.fromEntries(Object.entries(kept).filter(([key]) => Object.hasOwn(value, key)).map(([key, inner]) => [key, survivor((value as Record<string, unknown>)[key], inner)])) : null;
  }
  if (typeof value !== "string") return isKeys(kept) ? null : value;
  return kept instanceof RegExp && kept.test(value) || Array.isArray(kept) && kept.includes(value) ? value : null;
}

/** Leaves of these rows only what survives. `where` names them as `t`, with the Run as `$1`. */
async function reduce(tx: Queryable, table: string, { held, judged }: Survives, columns: readonly Column[], runId: string, where: string): Promise<void> {
  const holds = new Set(held.split(" "));
  const { rows } = await tx.query<{ id: string; row: Record<string, unknown> }>(`SELECT t.id, to_jsonb(t) AS row FROM ${table} t WHERE ${where} FOR UPDATE`, [runId]);
  for (const { id, row } of rows) {
    const sets: string[] = [], params: unknown[] = [id];
    for (const column of columns) {
      const value = row[column.name], isJson = /^jsonb?$/.test(column.type);
      if (value === null || value === undefined || holds.has(column.name)) continue;
      // A job that is at work, as the one that forgets is now, stays with its worker.
      if (column.name === "claimed_by" && (row.status === "claimed" || row.status === "running")) continue;
      // A column that is named may be one that a constraint needs, so what may not stay there becomes empty.
      const kept: Kept | undefined = judged[column.name];
      const left = (kept === undefined ? null : survivor(value, kept)) ?? (column.nullable && kept === undefined ? null : isJson ? Array.isArray(value) ? [] : {} : "");
      if (JSON.stringify(left) === JSON.stringify(value)) continue;
      params.push(isJson && left !== null ? JSON.stringify(left) : left);
      sets.push(`${column.name} = $${params.length}`);
    }
    if (sets.length) await tx.query(`UPDATE ${table} SET ${sets.join(", ")} WHERE id = $1`, params);
  }
}

const UUID = ID.source.slice(1, -1);
/**
 * The names in what it cost. A runtime reports which model it used, so that name stays only when it is known without
 * this question: a Host offers it as a choice, or another Run that is no question used it. The provider is named as it is
 * now. The key by which a row is written only once stays when it is made of our ids and numbers.
 */
async function forgetUsageNames(tx: Queryable, runId: string): Promise<void> {
  await tx.query(
    `UPDATE token_usage_events t SET
       model = CASE WHEN EXISTS (SELECT 1 FROM hosts WHERE jsonb_path_exists(capabilities_json, '$.installations.*[*].options.config_options[*] ? (@.category == "model").options[*].value ? (@ == $model)', jsonb_build_object('model', t.model)))
         OR EXISTS (SELECT 1 FROM token_usage_events other JOIN runs r ON r.id = other.run_id WHERE other.space_id = t.space_id AND other.model = t.model AND r.id <> $1 AND NOT ${contentWithheldSql("run", "r")}) THEN t.model END,
       provider_name_snapshot = (SELECT name FROM model_providers WHERE id = t.provider_id), provider_type = (SELECT provider_type FROM model_providers WHERE id = t.provider_id),
       idempotency_key = CASE WHEN t.idempotency_key ~ '^(runtime-context|local-cli|usage|forgotten)(:(${UUID}|[0-9a-f]{64}|proxy|[0-9]+))+$' THEN t.idempotency_key ELSE 'forgotten:' || t.id END
      WHERE t.run_id = $1`, [runId]);
}

/** Stands where a snapshot has to have a text and none may stay. */
const GONE = "forgotten";
/** Of the snapshot of what was sent. Its own ids are those of its row. */
const SENT = ids("project_id project_folder_id agent_id work_context_scope_id", plain("actual_tokens checkpoint_cursor", { delivered_at: TIME, capture_status: ContextCaptureStatusSchema.options, error_code: FAILED }));
const PLANNED = plain("total_window_tokens reserved_output_tokens provider_overhead_tokens planned_prompt_tokens", { allocations: plain(Object.keys(ContextWindowAllocationsSchema.shape).join(" ")) });

/**
 * What was planned to be sent, and what came of it. A snapshot is read back as a whole, so it is made anew as a valid one
 * with only what is listed above: what is not written here, and so every field that is added later, is forgotten.
 */
async function forgetSentNames(tx: Queryable, runId: string): Promise<void> {
  await tx.query("UPDATE invocation_deliveries SET delivery_metadata_json = '{}' WHERE invocation_id = $1", [runId]);
  await tx.query("UPDATE context_window_reconciliations SET model = NULL, plan_json = '{}' WHERE invocation_id = $1", [runId]);
  const { rows } = await tx.query<{ id: string; space_id: string; delivery_id: string; attempt: number; created_at: string; control_id: string; user_id: string | null; sent: { budget: unknown } }>(
    `SELECT s.id, s.space_id, s.delivery_id, s.attempt, to_jsonb(s.created_at) #>> '{}' AS created_at, s.safe_snapshot_json AS sent, d.execution_control_snapshot_id AS control_id, r.instructed_by_user_id AS user_id
       FROM invocation_snapshots s JOIN invocation_deliveries d ON d.id = s.delivery_id JOIN runs r ON r.id = s.invocation_id WHERE s.invocation_id = $1 FOR UPDATE OF s`, [runId]);
  for (const { id, space_id, delivery_id, attempt, created_at, control_id, user_id, sent } of rows) {
    const kept = survivor(sent, SENT) as Pick<InvocationSnapshotSafe, "project_id" | "project_folder_id" | "agent_id" | "work_context_scope_id" | "actual_tokens" | "checkpoint_cursor" | "delivered_at" | "capture_status" | "error_code">;
    const counts = survivor(sent.budget, PLANNED) as Pick<InvocationSnapshotSafe["budget"], "total_window_tokens" | "reserved_output_tokens" | "provider_overhead_tokens" | "planned_prompt_tokens" | "allocations">;
    const planned_tokens = counts.planned_prompt_tokens;
    const left: InvocationSnapshotSafe = {
      ...kept, id, space_id, delivery_id, attempt, created_at, planned_tokens, invocation_id: runId, actor: { type: "user", user_id: user_id ?? GONE },
      control_ref: { type: "execution_control_snapshot", id: control_id }, audit_refs: { delivery_id, invocation_snapshot_id: id, execution_control_snapshot_id: control_id, usage_source_id: GONE },
      runtime_session_binding_ref: null, setup_ref: null, acknowledgement: null, governing_policy_version_refs: [{ type: GONE, id: GONE }], source_refs: [], included_item_hashes: [], dropped_items: [], renderer_version: GONE,
      budget: {
        ...counts, model: null, tokenizer_version: GONE, overflow_blockers: [], model_catalog_version: counts.total_window_tokens === null ? ACP_RUNTIME_MANAGED_CATALOG_VERSION : GONE,
        // The counts have to add up, so all that was planned is one item.
        decisions: [{ item_id: GONE, decision: "included", reason: GONE, planned_tokens }],
      },
    };
    await tx.query("UPDATE invocation_snapshots SET safe_snapshot_json = $2 WHERE id = $1", [id, JSON.stringify(left)]);
  }
}

/** Removes what the Run was sent, what it streamed and what it answered. The Run stays as a record of time and place, and what it cost beside it. */
export async function forgetQuestionText(tx: Queryable, runId: string): Promise<void> {
  forgetChatText(runId);
  await tx.query("DELETE FROM host_thread_events WHERE run_id = $1", [runId]);
  await tx.query("UPDATE runs SET contract_snapshot_json = jsonb_set(contract_snapshot_json, '{workflow_input_json,reader_question,forgotten}', 'true') WHERE id = $1", [runId]);
  await forgetUsageNames(tx, runId);
  await forgetSentNames(tx, runId);
  const tables = survives();
  // The database is asked what its tables have, so that no column can be added without this seeing it.
  const { rows: columns } = await tx.query<Column>(
    `SELECT table_name AS of, column_name AS name, data_type AS type, is_nullable = 'YES' AS nullable FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ANY($1::varchar[])`, [Object.keys(tables)]);
  for (const [table, survive] of Object.entries(tables)) {
    // The job that forgets is one of its jobs.
    await reduce(tx, table, survive, columns.filter((column) => column.of === table && !SILENT.test(column.type)), runId, table === "runs" ? "t.id = $1" : table === "jobs" ? "t.payload_json->>'run_id' = $1"
      : table === "job_events" ? "t.job_id IN (SELECT id FROM jobs WHERE payload_json->>'run_id' = $1)" : "t.run_id = $1");
  }
}
