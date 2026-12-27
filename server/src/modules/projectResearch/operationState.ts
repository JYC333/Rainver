import { objectValue, optionalString } from "../routeUtils/common.js";
import { type ResearchStage } from "./operationProjection.js";
import { type ResearchOperationState } from "./operationProjection.js";

const RESEARCH_STAGES: readonly ResearchStage[] = [
  "monitor_setup",
  "backfill",
  "screening",
  "comparison",
  "synthesis",
  "idea_review",
  "complete",
  "failed",
];

export function researchState(value: unknown): ResearchOperationState {
  const source = JSON.parse(JSON.stringify(objectValue(value))) as Record<string, unknown>;
  const query = objectValue(source.query);
  const history = objectValue(source.history);
  const watermark = objectValue(source.watermark);
  const idempotency = objectValue(source.idempotency);
  const stageState = optionalString(source.stage_state);
  const historyMode = optionalString(history.mode);
  const queryHistoryMode = optionalString(query.history_mode);
  const sourceBackfillPlanId = optionalString(source.source_backfill_plan_id);
  const projectSourceBindingIds = stringArray(source.project_source_binding_ids);
  const sourcePostProcessingRuleIds = stringArray(source.source_post_processing_rule_ids);
  const sourceBackfillPlanIds = stringArray(source.source_backfill_plan_ids);
  const synthesisRunId = optionalString(source.synthesis_run_id);
  const researchScope = objectValue(source.research_scope);
  return {
    ...source,
    schema_version: "project_research_operation.v1",
    run_kind: ["baseline", "historical_backfill", "incremental", "question_rescreen", "synthesis_only"].includes(String(source.run_kind))
      ? source.run_kind
      : "baseline",
    workflow_id: optionalString(source.workflow_id) ?? "",
    query_strategy_id: optionalString(source.query_strategy_id),
    research_question: optionalString(source.research_question) ?? "",
    research_question_version: typeof source.research_question_version === "number" && Number.isInteger(source.research_question_version)
      ? source.research_question_version
      : 1,
    thread_scope: Array.isArray(source.thread_scope)
      ? source.thread_scope.flatMap((item) => {
        const row = objectValue(item);
        const threadId = optionalString(row.thread_id);
        const statement = optionalString(row.statement);
        const version = row.version;
        return threadId && statement && typeof version === "number" && Number.isInteger(version) && version >= 1
          ? [{ thread_id: threadId, version, kind: "question" as const, statement }]
          : [];
      })
      : [],
    research_scope: {
      sub_questions: stringArray(researchScope.sub_questions),
      in: stringArray(researchScope.in),
      out: stringArray(researchScope.out),
      must_have: stringArray(researchScope.must_have),
      nice_to_have: stringArray(researchScope.nice_to_have),
    },
    report_depth: source.report_depth === "quick" ? "quick" : "full",
    question_refine_skipped: source.question_refine_skipped === true,
    channel_ids: stringArray(source.channel_ids),
    project_source_binding_ids: projectSourceBindingIds,
    source_post_processing_rule_ids: sourcePostProcessingRuleIds,
    source_backfill_plan_id: sourceBackfillPlanId,
    source_backfill_plan_ids: sourceBackfillPlanIds.length > 0
      ? sourceBackfillPlanIds
      : sourceBackfillPlanId ? [sourceBackfillPlanId] : [],
    query: {
      source_channel_ids: stringArray(query.source_channel_ids),
      fingerprint: optionalString(query.fingerprint) ?? "",
      sort_by: optionalString(query.sort_by) ?? "submittedDate",
      history_mode: queryHistoryMode === "bounded_range" || queryHistoryMode === "all_available" ? queryHistoryMode : null,
      from: optionalString(query.from),
      to: optionalString(query.to),
    },
    history: {
      mode: historyMode === "bounded_range" || historyMode === "all_available" ? historyMode : null,
      from: optionalString(history.from),
      to: optionalString(history.to),
      max_items: typeof history.max_items === "number" && Number.isInteger(history.max_items) ? history.max_items : null,
    },
    watermark: {
      before: optionalString(watermark.before),
      after: optionalString(watermark.after),
      overlap_hours: typeof watermark.overlap_hours === "number" && Number.isFinite(watermark.overlap_hours)
        ? watermark.overlap_hours
        : 48,
    },
    source_item_ids: stringArray(source.source_item_ids),
    current_stage: researchStage(source.current_stage),
    stage_state: ["pending", "running", "waiting_review", "succeeded", "failed", "skipped"].includes(stageState ?? "")
      ? stageState
      : "pending",
    agent_id: optionalString(source.agent_id) ?? "",
    runtime_profile_id: optionalString(source.runtime_profile_id) ?? "",
    checkpoint_ids: stringArray(source.checkpoint_ids),
    synthesis_run_id: synthesisRunId,
    comparison_run_id: optionalString(source.comparison_run_id),
    comparison_source_item_ids: stringArray(source.comparison_source_item_ids),
    artifact_ids: stringArray(source.artifact_ids),
    partial: source.partial === true,
    coverage_degraded: source.coverage_degraded === true,
    monitoring_active: source.monitoring_active === true,
    idempotency: {
      key: optionalString(idempotency.key) ?? "",
      fingerprint: optionalString(idempotency.fingerprint) ?? "",
    },
  } as ResearchOperationState;
}

export function researchStage(value: unknown): ResearchStage {
  return RESEARCH_STAGES.includes(value as ResearchStage) ? (value as ResearchStage) : "monitor_setup";
}

export function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((item): item is string => typeof item === "string" && item.trim().length > 0))]
    : [];
}
