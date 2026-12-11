import { randomUUID } from "node:crypto";
import type { ServerConfig } from "../../../config.js";
import type { Queryable } from "../../routeUtils/common.js";
import { objectValue, optionalString } from "../../routeUtils/common.js";
import type { SpaceUserIdentity } from "../../routeUtils/common.js";
import { HttpError } from "../../routeUtils/common.js";
import { syncProjectCorpusDecisionForSourceItem } from "../../projects/corpusRepository.js";
import { ResearchMonitoringCoordinator } from "../../research/queryPlanning/monitoringCoordinator.js";
import { runOutputResult } from "../../runs/orchestrationResults.js";
import { comparisonBaselineAdmission } from "../notebookNotes.js";
import { researchStageRunIsCurrent } from "./synthesisCoordinator.js";
import { resolveResearchStageProvider, type ResolvedResearchProvider } from "../executionProfileService.js";
import {
  COMPARISON_BATCH_SIZE,
  ProjectResearchMonitorComparisonService,
  parseMonitorComparisons,
  type MonitorComparison,
} from "../monitorComparisonService.js";
import {
  deriveSkippedAfterScreeningSteps,
  researchState,
  advanceOperation,
  refreshOperation,
  type ResearchOperationState,
  type ResearchMutationResult,
} from "../operationProjection.js";
import {
  filterItemsForPublicationWindow,
  laterPublicationWatermark,
  latestPublicationWatermarkForItems,
} from "../monitoringWindow.js";

interface MonitoringOperation {
  id: string;
  space_id: string;
  project_id: string;
}

interface ScanCounts {
  relevant: number;
  maybe: number;
  excluded: number;
}

interface ResearchScanSummaryInput {
  spaceId: string;
  projectId: string;
  workflowId: string;
  operationId: string | null;
  scanKey: string;
  scanWindowStart: string | null;
  scanWindowEnd: string | null;
  scannedAt: string;
  newItemCount: number;
  relevantCount: number;
  maybeCount: number;
  excludedCount: number;
  onConflict?: "ignore" | "refresh_scan_time";
}

interface ProjectResearchMonitoringPorts {
  projectWriterActor(spaceId: string, projectId: string): Promise<string | null>;
  screeningProgressFor(
    spaceId: string,
    projectId: string,
    operationId: string,
    state: ResearchOperationState,
    operationCreatedAt?: string,
  ): Promise<NonNullable<ResearchOperationState["screening_progress"]>>;
  hasResearchQuestionDrift(spaceId: string, projectId: string, workflow: unknown): Promise<boolean>;
  appendPendingIncrementalItems(spaceId: string, projectId: string, workflowId: string, itemIds: string[]): Promise<void>;
  reconcileOperation(spaceId: string, operationId: string): Promise<void>;
  startEmptyScanPass(input: SourceScanCompletedInput, operationId: string): Promise<void>;
  activeHistoricalBackfill(spaceId: string, projectId: string, workflowId: string): Promise<MonitoringOperationRow | null>;
  backfillPlanForItems(spaceId: string, itemIds: string[]): Promise<Map<string, { last_plan_id: string | null; created_plan_id: string | null }>>;
  operationByIdempotency(spaceId: string, projectId: string, key: string): Promise<MonitoringOperationRow | null>;
  activeIncremental(spaceId: string, projectId: string, workflowId: string): Promise<MonitoringOperationRow | null>;
  activeResearchOperation(spaceId: string, projectId: string, workflowId: string): Promise<MonitoringOperationRow | null>;
  createIncrementalOperation(input: {
    identity: SpaceUserIdentity;
    projectId: string;
    workflowState: unknown;
    workflowId: string;
    sourceItemIds: string[];
    idempotencyKey: string;
    watermarkAfter: string | null;
  }): Promise<MonitoringOperationRow>;
  operation(spaceId: string, operationId: string): Promise<MonitoringOperationRow | null>;
  failOperation(operation: MonitoringOperationRow, message: string): Promise<void>;
  /** Fails the operation only while it is non-terminal and `isCurrent` holds under its row lock. */
  failOperationIfCurrent(
    operation: MonitoringOperationRow,
    isCurrent: (state: ResearchOperationState, row: { current_execution_id?: string | null }) => boolean,
    message: string,
    details?: { prepareState?: (state: ResearchOperationState) => void },
  ): Promise<boolean>;
  setWorkflowMonitoring(spaceId: string, projectId: string, workflowId: string, state: ResearchOperationState): Promise<void>;
  reconcileCompletedRun(spaceId: string, runId: string): Promise<void>;
  enqueueIntegrityMonitor(
    spaceId: string,
    userId: string | null,
    projectId: string,
    workflowId: string,
    reason: string,
  ): Promise<void>;
}

interface MonitoringOperationRow extends MonitoringOperation {
  status: string;
  progress_json: unknown;
  created_at?: string;
  current_execution_id?: string | null;
}

interface SourceScanCompletedInput {
  spaceId: string;
  sourceChannelId: string | null;
  scanJobId: string;
  scannedAt: string;
  scanWindowStart: string | null;
  scanWindowEnd: string | null;
  newItemCount: number;
}

/** Owns durable incremental-scan observations and adaptive query feedback. */
export class ProjectResearchMonitoringCoordinator {
  constructor(
    private readonly db: Queryable,
    private readonly config: ServerConfig | undefined,
    private readonly ports: ProjectResearchMonitoringPorts,
  ) {}

  async onSourceScanCompleted(input: SourceScanCompletedInput): Promise<void> {
    if (!input.sourceChannelId || input.newItemCount > 0) return;
    const workflows = await this.db.query<{ id: string; project_id: string }>(
      `SELECT object_id AS id, project_id
         FROM project_research_workflows
        WHERE space_id=$1 AND status='active'
          AND state_json @> $2::jsonb
          AND state_json @> '{"monitoring":{"active":true}}'::jsonb`,
      [input.spaceId, JSON.stringify({ channel_ids: [input.sourceChannelId] })],
    );
    for (const workflow of workflows.rows) {
      const operations = await this.db.query<{
        id: string; space_id: string; project_id: string; status: string; progress_json: unknown; created_at?: string;
      }>(
        `SELECT id, space_id, project_id, status, progress_json, created_at
           FROM project_operations
          WHERE space_id=$1 AND project_id=$2 AND kind='research'
            AND status='active'
            AND progress_json->>'workflow_id'=$3
            AND progress_json->>'run_kind'='incremental'
            AND COALESCE((progress_json->>'awaiting_source_scan')::boolean,false)=true
          ORDER BY created_at DESC LIMIT 1`,
        [input.spaceId, workflow.project_id, workflow.id],
      );
      const operation = operations.rows[0];
      if (!operation) {
        await this.insertScanSummary({
          spaceId: input.spaceId,
          projectId: workflow.project_id,
          workflowId: workflow.id,
          operationId: null,
          scanKey: `source-scan-day:${workflow.id}:${input.scannedAt.slice(0, 10)}`,
          scanWindowStart: input.scanWindowStart,
          scanWindowEnd: input.scanWindowEnd,
          scannedAt: input.scannedAt,
          newItemCount: 0,
          relevantCount: 0,
          maybeCount: 0,
          excludedCount: 0,
          onConflict: "refresh_scan_time",
        });
        continue;
      }
      await this.ports.startEmptyScanPass(input, operation.id);
    }
  }

  async completeEmptyScanPass(
    input: SourceScanCompletedInput,
    operationId: string,
  ): Promise<void> {
    const operationResult = await this.db.query<MonitoringOperationRow>(
      `SELECT id,space_id,project_id,status,progress_json,created_at
         FROM project_operations
        WHERE id=$1 AND space_id=$2 AND status='active'
        FOR UPDATE`,
      [operationId, input.spaceId],
    );
    const operation = operationResult.rows[0];
    if (!operation) return;
    const state = researchState(operation.progress_json);
    if (state.run_kind !== "incremental" || !state.awaiting_source_scan) return;
    if (await this.hasUnfinishedRegularScans(input.spaceId, state.channel_ids, input.scanJobId)) return;
    const pendingPostProcessing = await this.db.query<{ count: string }>(
      `SELECT (
         (SELECT count(*) FROM source_post_processing_runs
           WHERE space_id=$1 AND source_channel_id=ANY($2::text[])
             AND (status IN ('queued','running')
               OR (status='succeeded' AND project_id=$3 AND research_reconciled_at IS NULL
                 AND CASE WHEN jsonb_typeof(input_item_ids_json)='array'
                          THEN jsonb_array_length(input_item_ids_json)>0 ELSE false END)))
         +
         (SELECT count(*) FROM jobs
           WHERE space_id=$1 AND job_type='source_post_processing_event' AND status IN ('pending','claimed','running')
             AND payload_json->>'source_channel_id'=ANY($2::text[]))
       )::text AS count`,
      [input.spaceId, state.channel_ids, operation.project_id],
    );
    if (Number(pendingPostProcessing.rows[0]?.count ?? 0) > 0) return;
    const progress = await this.ports.screeningProgressFor(
      input.spaceId,
      operation.project_id,
      operation.id,
      state,
      operation.created_at,
    );
    const result = await advanceOperation(this.db, input.spaceId, operation.id, {
      from: ["monitor_setup", "backfill", "screening"],
      to: "complete",
      mutate: ({ state: current }) => {
        current.awaiting_source_scan = false;
        current.watermark = {
          before: current.watermark.after ?? input.scanWindowStart,
          after: laterPublicationWatermark(
            current.watermark.after,
            input.scanWindowEnd,
          ),
          overlap_hours: current.watermark.overlap_hours,
        };
        current.stage_state = "skipped";
        current.screening_progress = {
          ...progress,
          phase: "completed",
          total_items: 0,
          classified_items: 0,
          unclassified_items: 0,
          message: "The monitoring scan completed with no new material.",
          updated_at: input.scannedAt,
        };
      },
      stepOverrides: deriveSkippedAfterScreeningSteps(),
    });
    if (result.applied && result.row && result.state) {
      await this.recordScanSummary(
        result.row,
        result.state,
        { relevant: 0, maybe: 0, excluded: 0 },
      );
    }
  }

  async reconcilePostProcessingRun(spaceId: string, runId: string): Promise<void> {
    const scope = await this.db.query<{ project_id: string | null; status: string; research_reconciled_at: string | null }>(
      `SELECT project_id,status,research_reconciled_at FROM source_post_processing_runs WHERE id=$1 AND space_id=$2`,
      [runId, spaceId],
    );
    const scopedRun = scope.rows[0];
    if (!scopedRun || scopedRun.status !== "succeeded" || !scopedRun.project_id || scopedRun.research_reconciled_at) return;
    const project = await this.db.query<{ status: string }>(
      `SELECT status FROM projects WHERE id=$1 AND space_id=$2 AND deleted_at IS NULL FOR UPDATE`,
      [scopedRun.project_id, spaceId],
    );
    if (!project.rows[0] || project.rows[0].status !== "active") {
      await this.markPostProcessingReconciled(spaceId, runId);
      return;
    }
    const result = await this.db.query<{
      id: string; project_id: string | null; source_channel_id: string; status: string;
      input_item_ids_json: unknown; triggered_by_user_id: string | null; research_reconciled_at: string | null;
    }>(
      `SELECT id, project_id, source_channel_id, status, input_item_ids_json, triggered_by_user_id,
              research_reconciled_at
         FROM source_post_processing_runs WHERE id=$1 AND space_id=$2 FOR UPDATE`,
      [runId, spaceId],
    );
    const run = result.rows[0];
    if (!run || run.status !== "succeeded" || !run.project_id || run.research_reconciled_at) return;
    if (run.project_id !== scopedRun.project_id) throw new HttpError(409, "Post-processing Project changed during reconciliation");
    const processedSourceItemIds = stringArray(run.input_item_ids_json);
    if (processedSourceItemIds.length === 0) {
      await this.markPostProcessingReconciled(spaceId, runId);
      return;
    }
    const workflows = await this.db.query<{ id: string; state_json: unknown }>(
      `SELECT workflow.object_id AS id,workflow.state_json FROM project_research_workflows workflow
        WHERE workflow.space_id=$1 AND workflow.project_id=$2 AND workflow.status='active'
          AND COALESCE(workflow.state_json->'channel_ids','[]'::jsonb) ? $3
        ORDER BY workflow.object_id`,
      [spaceId, run.project_id, run.source_channel_id],
    );
    const projectId = run.project_id;
    // Defer the entire run before applying any Workflow effects. Otherwise
    // a retry for one waiting Workflow can deliver the same items to another.
    for (const workflow of workflows.rows) {
      const active = await this.ports.activeIncremental(spaceId, projectId, workflow.id);
      if (!active) continue;
      const waiting = researchState(active.progress_json);
      if (waiting.awaiting_source_scan && waiting.source_item_ids.length === 0
        && await this.hasUnfinishedRegularScans(spaceId, waiting.channel_ids)) return;
    }

    try {
      for (const sourceItemId of processedSourceItemIds) {
        await syncProjectCorpusDecisionForSourceItem(this.db, { spaceId, sourceItemId, projectId });
      }
      for (const workflow of workflows.rows) {
        await this.reconcileRunForWorkflow(spaceId, { ...run, project_id: projectId }, workflow, processedSourceItemIds);
      }
    } finally {
      await this.markPostProcessingReconciled(spaceId, runId);
    }
  }

  private async hasUnfinishedRegularScans(spaceId: string, channelIds: string[], completedJobId?: string): Promise<boolean> {
    const result = await this.db.query<{ pending: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM extraction_jobs
          WHERE space_id = $1 AND job_type = 'connection_scan'
            AND metadata_json->>'source_channel_id' = ANY($2::text[])
            AND id IS DISTINCT FROM $3
            AND NULLIF(metadata_json->>'source_backfill_plan_id', '') IS NULL
            AND status IN ('pending', 'running')
       ) AS pending`,
      [spaceId, channelIds, completedJobId ?? null],
    );
    return result.rows[0]?.pending ?? false;
  }

  /**
   * An incremental Operation created ahead of its scan is waiting for the
   * scan's items. The scan found some, so `onSourceScanCompleted` did not end
   * it, but the run that processed them brought none this Workflow can take
   * (outside the publication window, held back by question drift, already
   * claimed by another Operation). Nothing else would end it: the reconcile
   * pass skips an Operation still waiting for its scan, so it stays active and
   * blocks every other research action until a later scan happens to find
   * nothing at all. The wait is over; it ends the way an empty scan ends it.
   */
  private async releaseIncrementalWaitingForScan(
    spaceId: string,
    projectId: string,
    workflowId: string,
    watermarkAfter: string | null,
  ): Promise<void> {
    const active = await this.ports.activeIncremental(spaceId, projectId, workflowId);
    if (!active) return;
    const waiting = researchState(active.progress_json);
    if (!waiting.awaiting_source_scan || waiting.source_item_ids.length > 0) return;
    const now = new Date().toISOString();
    const progress = await this.ports.screeningProgressFor(spaceId, projectId, active.id, waiting, active.created_at);
    const result = await advanceOperation(this.db, spaceId, active.id, {
      from: ["monitor_setup", "backfill", "screening"],
      to: "complete",
      mutate: ({ state: current }) => {
        current.awaiting_source_scan = false;
        current.watermark = {
          before: current.watermark.after,
          after: laterPublicationWatermark(current.watermark.after, watermarkAfter),
          overlap_hours: current.watermark.overlap_hours,
        };
        current.stage_state = "skipped";
        current.screening_progress = {
          ...progress,
          phase: "completed",
          total_items: 0,
          classified_items: 0,
          unclassified_items: 0,
          message: "The monitoring scan found no new material within this Workflow's window.",
          updated_at: now,
        };
      },
      stepOverrides: deriveSkippedAfterScreeningSteps(),
    });
    if (result.applied && result.row && result.state) {
      await this.recordScanSummary(result.row, result.state, { relevant: 0, maybe: 0, excluded: 0 });
    }
  }

  private async reconcileRunForWorkflow(
    spaceId: string,
    run: { project_id: string; source_channel_id: string; triggered_by_user_id: string | null },
    workflow: { id: string; state_json: unknown },
    processedSourceItemIds: string[],
  ): Promise<void> {
    const state = researchState(workflow.state_json);
    const monitoring = objectValue(objectValue(workflow.state_json).monitoring);
    const monitoringActive = monitoring.active === true || state.monitoring_active;
    const cursor = await this.db.query<{ metadata_json: unknown }>(
      `SELECT metadata_json FROM scheduler_tasks WHERE task_type='source_channel_scan' AND task_key=$1 AND space_id=$2 LIMIT 1`,
      [run.source_channel_id, spaceId],
    );
    const priorWatermark = optionalString(monitoring.watermark_after);
    const observedWatermark = optionalString(
      objectValue(objectValue(cursor.rows[0]?.metadata_json).cursor).last_published_at,
    ) ?? await latestPublicationWatermarkForItems(this.db, {
      spaceId,
      sourceItemIds: processedSourceItemIds,
      sourceChannelId: run.source_channel_id,
    });
    const watermarkAfter = laterPublicationWatermark(priorWatermark, observedWatermark);
    if (!monitoringActive) {
      if (state.source_backfill_plan_id) {
        const baseline = await this.db.query<{ id: string; progress_json: unknown }>(
          `SELECT id, progress_json FROM project_operations
            WHERE space_id=$1 AND project_id=$2 AND kind='research'
              AND ($3 = ANY(ARRAY(SELECT jsonb_array_elements_text(COALESCE(progress_json->'source_backfill_plan_ids', '[]'::jsonb)))) OR progress_json->>'source_backfill_plan_id'=$4)
            ORDER BY created_at DESC LIMIT 1`,
          [spaceId, run.project_id, state.source_backfill_plan_id, state.source_backfill_plan_id],
        );
        const baselineOperation = baseline.rows[0];
        if (baselineOperation) {
          const baselineState = researchState(baselineOperation.progress_json);
          if (baselineState.current_stage === "backfill" || baselineState.current_stage === "screening") {
            await this.ports.reconcileOperation(spaceId, baselineOperation.id);
          } else {
            await this.ports.appendPendingIncrementalItems(spaceId, run.project_id, workflow.id, processedSourceItemIds);
          }
        }
      }
      return;
    }
    const historical = await this.ports.activeHistoricalBackfill(spaceId, run.project_id, workflow.id);
    if (historical) {
      const origins = await this.ports.backfillPlanForItems(spaceId, processedSourceItemIds);
      const historicalPlanIds = researchState(historical.progress_json).source_backfill_plan_ids;
      const historicalIds = processedSourceItemIds.filter((id) => historicalPlanIds.includes(origins.get(id)?.created_plan_id ?? ""));
      const historicalUpdates = processedSourceItemIds.filter((id) => historicalPlanIds.includes(origins.get(id)?.last_plan_id ?? ""));
      const unscopedIds = processedSourceItemIds.filter((id) => !historicalIds.includes(id) && !historicalUpdates.includes(id));
      const pendingIds = await filterItemsForPublicationWindow(this.db, {
        spaceId,
        sourceItemIds: unscopedIds,
        watermark: priorWatermark,
        overlapHours: state.watermark.overlap_hours,
      });
      if (historicalIds.length > 0) {
        await refreshOperation(this.db, spaceId, historical.id, ({ state: current }) => {
          current.source_item_ids = unique([...current.source_item_ids, ...historicalIds]);
          current.watermark = { before: current.watermark.after, after: watermarkAfter, overlap_hours: current.watermark.overlap_hours };
        });
      }
      if (pendingIds.length > 0) await this.ports.appendPendingIncrementalItems(spaceId, run.project_id, workflow.id, pendingIds);
      await this.ports.reconcileOperation(spaceId, historical.id);
      return;
    }
    const sourceItemIds = await filterItemsForPublicationWindow(this.db, {
      spaceId,
      sourceItemIds: processedSourceItemIds,
      watermark: priorWatermark,
      overlapHours: state.watermark.overlap_hours,
    });
    if (sourceItemIds.length === 0) {
      return this.releaseIncrementalWaitingForScan(spaceId, run.project_id, workflow.id, watermarkAfter);
    }
    if (await this.ports.hasResearchQuestionDrift(spaceId, run.project_id, workflow.state_json)) {
      await this.ports.appendPendingIncrementalItems(spaceId, run.project_id, workflow.id, sourceItemIds);
      return this.releaseIncrementalWaitingForScan(spaceId, run.project_id, workflow.id, watermarkAfter);
    }
    const idempotencyKey = `source-post-processing:${run.source_channel_id}:${workflow.id}:${sourceItemIds[0]}`;
    const prior = await this.ports.operationByIdempotency(spaceId, run.project_id, idempotencyKey);
    if (prior && prior.status !== "failed" && prior.status !== "cancelled") {
      return this.releaseIncrementalWaitingForScan(spaceId, run.project_id, workflow.id, watermarkAfter);
    }
    const active = await this.ports.activeIncremental(spaceId, run.project_id, workflow.id);
    if (active) {
      await refreshOperation(this.db, spaceId, active.id, ({ state: current }) => {
        current.source_item_ids = unique([...current.source_item_ids, ...sourceItemIds]);
        current.awaiting_source_scan = false;
        current.watermark = { before: current.watermark.after, after: watermarkAfter, overlap_hours: current.watermark.overlap_hours };
      });
      await this.ports.reconcileOperation(spaceId, active.id);
      return;
    }
    if (await this.ports.activeResearchOperation(spaceId, run.project_id, workflow.id)) {
      await this.ports.appendPendingIncrementalItems(spaceId, run.project_id, workflow.id, sourceItemIds);
      return;
    }
    const actor = run.triggered_by_user_id ?? await this.ports.projectWriterActor(spaceId, run.project_id);
    if (!actor) return;
    const created = await this.ports.createIncrementalOperation({
      identity: { spaceId, userId: actor }, projectId: run.project_id, workflowState: workflow.state_json,
      workflowId: workflow.id, sourceItemIds, idempotencyKey, watermarkAfter,
    });
    await this.ports.reconcileOperation(spaceId, created.id);
  }

  async queueComparison(input: {
    spaceId: string;
    userId: string;
    projectId: string;
    operationId: string;
    workflowId: string;
  }): Promise<ResearchMutationResult> {
    const result = await advanceOperation(this.db, input.spaceId, input.operationId, {
      from: ["screening", "comparison", "failed"],
      to: "comparison",
      mutate: async ({ db, state }) => {
        state.stage_state = "running";
        if (state.current_stage === "failed") {
          // Resume, don't restart: the batch that was in flight when this
          // failed (comparison_source_item_ids) never got a queued
          // replacement, so put it back at the front of the pending queue
          // instead of dropping it. Leave comparison_pending_source_item_ids
          // (later batches) and comparison_results_json (already-classified
          // material from earlier, successful batches) untouched — wiping it
          // here would silently discard real LLM output over one transient
          // bad batch and finalize the scan as "skipped" instead of retried.
          state.comparison_pending_source_item_ids = [
            ...(state.comparison_source_item_ids ?? []),
            ...(state.comparison_pending_source_item_ids ?? []),
          ];
          state.comparison_run_id = null;
          state.comparison_source_item_ids = [];
        }
        delete state.failed_stage;
        if (state.comparison_run_id) return;
        // First entry into the comparison stage: seed the batch queue from
        // scratch. A re-entry after a batch completed (comparison_run_id
        // cleared, comparison_pending_source_item_ids left over) keeps going
        // from where it left off instead of resetting.
        let pendingIds = state.comparison_pending_source_item_ids ?? [...state.source_item_ids];
        let failedIds = state.comparison_failed_source_item_ids ?? [];
        if (state.comparison_results_json === undefined) state.comparison_results_json = [];
        let degraded = state.comparison_degraded === true;
        const service = new ProjectResearchMonitorComparisonService(db);
        let provider: Promise<ResolvedResearchProvider> | null = null;
        const resolveProvider = () => provider ??= resolveResearchStageProvider(
          db,
          { spaceId: input.spaceId, userId: input.userId },
          state.runtime_profile_id || null,
        );
        while (true) {
          // The pending pool batches normally (BATCH_SIZE at a time, or 1 at
          // a time once degraded); the failed pool — items a batch already
          // failed to classify once — always retries one at a time, never
          // re-batched, so a second bad response only costs that one item.
          const fromFailedPool = pendingIds.length === 0 && failedIds.length > 0;
          if (fromFailedPool) degraded = true;
          const pool = fromFailedPool ? failedIds : pendingIds;
          if (pool.length === 0) break;
          const size = fromFailedPool || degraded ? 1 : COMPARISON_BATCH_SIZE;
          const batch = pool.slice(0, size);
          const rest = pool.slice(size);
          const queued = await service.queue({
            spaceId: input.spaceId,
            userId: input.userId,
            projectId: input.projectId,
            workflowId: input.workflowId,
            operationId: input.operationId,
            resolveProvider,
            researchQuestion: state.research_question || "approved research corpus",
            sourceItemIds: batch,
          });
          // A missing baseline is a property of the project, not of this
          // batch, so retrying the next batch would report the same absence
          // once per batch and still produce nothing. Stop the stage here and
          // record why, leaving the pools intact so the comparison resumes
          // once the user gives some note the `understanding` role.
          if (queued.outcome === "no_baseline") {
            if (fromFailedPool) failedIds = pool; else pendingIds = pool;
            state.comparison_missing_baseline_role = queued.role;
            break;
          }
          if (fromFailedPool) failedIds = rest; else pendingIds = rest;
          if (queued.outcome === "queued") {
            state.comparison_run_id = queued.runId;
            state.comparison_source_item_ids = queued.sourceItemIds;
            state.comparison_pending_source_item_ids = pendingIds;
            state.comparison_failed_source_item_ids = failedIds;
            state.comparison_degraded = degraded;
            delete state.comparison_missing_baseline_role;
            state.heartbeat_at = new Date().toISOString();
            return;
          }
          // Nothing in this batch was eligible (e.g. every item in it was
          // screened out) — try the next one instead of stalling here.
        }
        state.comparison_pending_source_item_ids = pendingIds;
        state.comparison_failed_source_item_ids = failedIds;
        state.comparison_degraded = degraded;
      },
      stepOverrides: (state) => [
        { seq: 0, status: "done" }, { seq: 1, status: "done" }, { seq: 2, status: "done" },
        { seq: 3, status: "active", detail: {
          run_id: state.comparison_run_id,
          remaining_batches: Math.ceil((state.comparison_pending_source_item_ids?.length ?? 0) / COMPARISON_BATCH_SIZE)
            + (state.comparison_failed_source_item_ids?.length ?? 0),
          // Present only when the stage is waiting on a baseline. The material
          // are still queued; what is missing is the note to compare them to.
          ...(state.comparison_missing_baseline_role
            ? { missing_baseline_role: state.comparison_missing_baseline_role }
            : {}),
        } },
        { seq: 4, status: "skipped" },
      ],
      onStale: "noop",
    });
    if (result.applied && result.state && !result.state.comparison_run_id
      && (result.state.comparison_pending_source_item_ids?.length ?? 0) === 0
      && (result.state.comparison_failed_source_item_ids?.length ?? 0) === 0) {
      await this.finalizeComparisonStage(input.spaceId, input.projectId, input.workflowId, input.operationId, null, input.userId);
    }
    return result;
  }

  /**
   * Writes the comparisons accumulated across every batch (once) and
   * transitions the operation out of "comparison". Reached either from
   * queueComparison (every remaining batch had zero eligible material) or
   * reconcileCompletedComparison (the last batch just finished).
   */
  private async finalizeComparisonStage(
    spaceId: string,
    projectId: string,
    workflowId: string,
    operationId: string,
    finalizingRunId: string | null,
    instructedByUserId: string | null,
  ): Promise<void> {
    const row = await this.ports.operation(spaceId, operationId);
    if (!row) return;
    const state = researchState(row.progress_json);
    const comparisons = state.comparison_results_json ?? [];
    // Every staged batch is published together here, so every batch's frozen baseline is
    // rechecked now, not only the one that just finished. A result whose Run is unknown or
    // whose baseline is no longer admissible is refused: it is put back in the pending pool
    // (a retry compares it again under a fresh baseline) and the operation fails unpublished.
    const refused = await this.inadmissibleStagedComparisons(spaceId, operationId, state);
    if (refused.length > 0) {
      // The re-pend and the failure are one write under the Project then
      // operation lock, and only while the operation is still the finalize
      // this pass observed: in comparison, no comparison Run queued and no
      // batch left. A newer Run or attempt keeps its own queue and status.
      const drop = new Set(refused);
      await this.ports.failOperationIfCurrent(
        row,
        (current) => current.current_stage === "comparison"
          && !current.comparison_run_id
          && (current.comparison_pending_source_item_ids?.length ?? 0) === 0
          && (current.comparison_failed_source_item_ids?.length ?? 0) === 0,
        "Staged monitoring comparison results could not be re-verified against their frozen baselines",
        {
          prepareState: (current) => {
            const staged = new Set((current.comparison_results_json ?? []).map((item) => item.source_item_id));
            current.comparison_results_json = (current.comparison_results_json ?? []).filter((item) => !drop.has(item.source_item_id));
            current.comparison_result_run_ids = Object.fromEntries(Object.entries(current.comparison_result_run_ids ?? {}).filter(([id]) => !drop.has(id)));
            current.comparison_pending_source_item_ids = [...new Set([
              ...(current.comparison_pending_source_item_ids ?? []),
              ...refused.filter((id) => staged.has(id)),
            ])];
          },
        },
      );
      return;
    }
    const runId = finalizingRunId ?? state.comparison_run_id ?? "";
    const signalIds = comparisons.length > 0 && runId
      ? (await new ProjectResearchMonitorComparisonService(this.db).persistComparisons({
        spaceId, projectId, workflowId, operationId, runId, comparisons,
        researchQuestion: state.research_question || "approved research corpus",
        threadScope: state.thread_scope,
        instructedByUserId,
      })).signalIds
      : [];
    await advanceOperation(this.db, spaceId, operationId, {
      from: ["comparison"],
      to: "complete",
      mutate: ({ state: current }) => {
        current.stage_state = comparisons.length > 0 ? "succeeded" : "skipped";
        current.monitoring_active = true;
        current.heartbeat_at = new Date().toISOString();
      },
      stepOverrides: [
        { seq: 0, status: "done" }, { seq: 1, status: "done" }, { seq: 2, status: "done" },
        comparisons.length > 0
          ? { seq: 3, status: "done", detail: { run_id: runId, signal_ids: signalIds, comparison_count: comparisons.length } }
          : { seq: 3, status: "skipped", detail: { reason: "No eligible material to compare" } },
        { seq: 4, status: "skipped" },
      ],
    });
    const completed = await this.ports.operation(spaceId, operationId);
    if (completed?.status === "completed") {
      await this.ports.setWorkflowMonitoring(spaceId, projectId, workflowId, researchState(completed.progress_json));
      if (comparisons.length > 0) {
        await this.ports.enqueueIntegrityMonitor(spaceId, instructedByUserId, projectId, workflowId, "comparison_complete");
      }
    }
  }

  /** Source items whose staged comparison has no recorded Run of this operation, or whose Run's frozen baseline is not admissible now. */
  private async inadmissibleStagedComparisons(spaceId: string, operationId: string, state: ResearchOperationState): Promise<string[]> {
    const runs = state.comparison_result_run_ids ?? {};
    const refused: string[] = [];
    const verdicts = new Map<string, boolean>();
    for (const { source_item_id: itemId } of state.comparison_results_json ?? []) {
      const runId = runs[itemId];
      if (!runId) { refused.push(itemId); continue; }
      let admitted = verdicts.get(runId);
      if (admitted === undefined) {
        const run = (await this.db.query<{ contract_snapshot_json: unknown }>(
          `SELECT contract_snapshot_json FROM runs WHERE id=$1 AND space_id=$2`, [runId, spaceId],
        )).rows[0];
        const input = objectValue(objectValue(run?.contract_snapshot_json).workflow_input_json);
        admitted = !!run && objectValue(input.project_research).operation_id === operationId
          && await comparisonBaselineAdmission(this.db, spaceId, input) === "admitted";
        verdicts.set(runId, admitted);
      }
      if (!admitted) refused.push(itemId);
    }
    return refused;
  }

  async reconcileComparisonStage(
    spaceId: string,
    operation: MonitoringOperationRow,
    state: ResearchOperationState,
  ): Promise<void> {
    const runId = state.comparison_run_id;
    if (!runId) {
      const actor = await this.ports.projectWriterActor(spaceId, operation.project_id);
      if (!actor) return this.ports.failOperation(operation, "Monitoring comparison requires a project writer");
      await this.queueComparison({
        spaceId,
        userId: actor,
        projectId: operation.project_id,
        operationId: operation.id,
        workflowId: state.workflow_id,
      });
      return;
    }
    const run = await this.db.query<{ status: string }>(
      `SELECT status FROM runs WHERE id=$1 AND space_id=$2`,
      [runId, spaceId],
    );
    if (!run.rows[0]) return this.ports.failOperation(operation, "The monitoring comparison run no longer exists");
    if (["succeeded", "degraded", "failed", "cancelled"].includes(run.rows[0].status)) {
      await this.ports.reconcileCompletedRun(spaceId, runId);
      return;
    }
    await refreshOperation(this.db, spaceId, operation.id, ({ state: current }) => {
      current.heartbeat_at = new Date().toISOString();
    });
  }

  async reconcileCompletedComparison(input: {
    spaceId: string;
    projectId: string;
    workflowId: string;
    operation: MonitoringOperationRow;
    runId: string;
    instructedByUserId: string | null;
    output: unknown;
    expectedSourceItemIds: string[];
  }): Promise<void> {
    // Set once this Run's batch was staged: the finalize that follows is then
    // this callback's own, so its failure still belongs to the operation.
    let staged = false;
    try {
      // parseMonitorComparisons never throws for content problems — it
      // returns whatever subset of expectedSourceItemIds actually got a
      // valid, matching entry. Anything left over gets routed below rather
      // than discarding the whole batch or failing the operation over it.
      // input.output is the canonical run-output envelope; the comparisons
      // are its `.result`, whichever execution kind produced it.
      const matched: MonitorComparison[] = parseMonitorComparisons(runOutputResult(input.output), input.expectedSourceItemIds);
      const matchedIds = new Set(matched.map((item) => item.source_item_id));
      const unmatched = input.expectedSourceItemIds.filter((id) => !matchedIds.has(id));
      const wasBatch = input.expectedSourceItemIds.length > 1;
      const updated = await refreshOperation(this.db, input.spaceId, input.operation.id, ({ row, state }) => {
        if (["completed", "failed", "cancelled"].includes(row.status)) return false;
        if (!researchStageRunIsCurrent(state, "monitor_compare", input.runId)) return false;
        const existing = state.comparison_results_json ?? [];
        const bySourceItemId = new Map(existing.map((item) => [item.source_item_id, item]));
        for (const item of matched) bySourceItemId.set(item.source_item_id, item);
        state.comparison_results_json = [...bySourceItemId.values()];
        state.comparison_result_run_ids = { ...(state.comparison_result_run_ids ?? {}), ...Object.fromEntries(matched.map((item) => [item.source_item_id, input.runId])) };
        state.comparison_run_id = null;
        state.heartbeat_at = new Date().toISOString();
        if (wasBatch) {
          // A batch response left some items unclassified — give each one
          // its own one-at-a-time retry instead of losing the rest of an
          // otherwise-good batch.
          if (unmatched.length > 0) {
            state.comparison_failed_source_item_ids = [...(state.comparison_failed_source_item_ids ?? []), ...unmatched];
          }
          // The model matched *nothing* in this batch — a stronger signal
          // than one bad entry that batching itself isn't working right now.
          // The model fabricated comparisons for items that were never sent
          // and do not exist. Drop to one-at-a-time for every item still
          // left, not just this batch's leftovers.
          if (matched.length === 0) state.comparison_degraded = true;
        }
        // A solo (one-at-a-time) retry that still didn't match is simply
        // left without a stance — it is not requeued again, so a single
        // persistently uncooperative item can never loop forever.
      });
      if (!updated.applied) return;
      staged = true;
      const nothingLeft = (updated.state?.comparison_pending_source_item_ids?.length ?? 0) === 0
        && (updated.state?.comparison_failed_source_item_ids?.length ?? 0) === 0;
      if (nothingLeft) {
        await this.finalizeComparisonStage(
          input.spaceId, input.projectId, input.workflowId, input.operation.id, input.runId, input.instructedByUserId,
        );
      }
    } catch (error) {
      // A superseded or re-delivered Run's error must not fail the operation.
      // After staging the Run is no longer bound, so its finalize error is
      // attributed to the pass execution that staged it: a later execution
      // (a retry) or a newly queued comparison Run is not overwritten.
      const stagingExecutionId = input.operation.current_execution_id;
      await this.ports.failOperationIfCurrent(
        input.operation,
        (state, row) => staged
          ? (stagingExecutionId === undefined || row.current_execution_id === stagingExecutionId)
            && state.current_stage === "comparison" && !state.comparison_run_id
          : researchStageRunIsCurrent(state, "monitor_compare", input.runId),
        error instanceof Error ? error.message : "Monitoring comparison output is invalid",
      );
    }
  }

  private async markPostProcessingReconciled(spaceId: string, runId: string): Promise<void> {
    await this.db.query(
      `UPDATE source_post_processing_runs SET research_reconciled_at=$3 WHERE id=$1 AND space_id=$2`,
      [runId, spaceId, new Date().toISOString()],
    );
  }

  async recordScanSummary(
    operation: MonitoringOperation,
    state: ResearchOperationState,
    counts: ScanCounts,
  ): Promise<void> {
    // scannedAt is when this scan actually ran; watermark.after is the
    // publication-date cursor of the newest source item it picked up. These
    // can differ by months, so they must not be conflated.
    const scannedAt = new Date().toISOString();
    const scanSummaryId = await this.insertScanSummary({
      spaceId: operation.space_id,
      projectId: operation.project_id,
      workflowId: state.workflow_id,
      operationId: operation.id,
      scanKey: `operation:${operation.id}`,
      scanWindowStart: state.watermark.before ?? null,
      scanWindowEnd: state.watermark.after ?? scannedAt,
      scannedAt,
      newItemCount: state.source_item_ids.length,
      relevantCount: counts.relevant,
      maybeCount: counts.maybe,
      excludedCount: counts.excluded,
    });
    if (!scanSummaryId || !this.config || !state.query_strategy_id) return;
    const actor = await this.ports.projectWriterActor(operation.space_id, operation.project_id);
    if (!actor) return;
    const screeningProgress = objectValue(state.screening_progress);
    const screeningStartedAt = optionalString(screeningProgress.started_at);
    const screeningUpdatedAt = optionalString(screeningProgress.updated_at);
    const queueLatencyMs = screeningStartedAt && screeningUpdatedAt
      ? Math.max(0, Date.parse(screeningUpdatedAt) - Date.parse(screeningStartedAt))
      : null;
    try {
      await new ResearchMonitoringCoordinator(this.db, this.config).recordAndMaybePropose({
        identity: { spaceId: operation.space_id, userId: actor },
        projectId: operation.project_id,
        strategyId: state.query_strategy_id,
        scanSummaryId,
        observedAt: scannedAt,
        newCandidateCount: state.source_item_ids.length,
        relevantCount: counts.relevant,
        maybeCount: counts.maybe,
        excludedCount: counts.excluded,
        queueLatencyMs: Number.isFinite(queueLatencyMs) ? queueLatencyMs : null,
      });
    } catch (error) {
      process.stderr.write(`[project-research.monitoring-feedback] ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  async insertScanSummary(input: ResearchScanSummaryInput): Promise<string | null> {
    const conflictAction = input.onConflict === "refresh_scan_time"
      ? "DO UPDATE SET scanned_at = EXCLUDED.scanned_at, scan_window_end = EXCLUDED.scan_window_end"
      : "DO NOTHING";
    const inserted = await this.db.query<{ id: string }>(
      `INSERT INTO research_scan_summaries (
         id,space_id,project_id,workflow_id,operation_id,scan_key,scan_window_start,scan_window_end,
         scanned_at,new_item_count,relevant_count,maybe_count,excluded_count,created_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (space_id,workflow_id,scan_key) WHERE workflow_id IS NOT NULL ${conflictAction}
       RETURNING id`,
      [randomUUID(), input.spaceId, input.projectId, input.workflowId, input.operationId, input.scanKey,
        input.scanWindowStart, input.scanWindowEnd, input.scannedAt, input.newItemCount,
        input.relevantCount, input.maybeCount, input.excludedCount, new Date().toISOString()],
    );
    if (inserted.rows[0]?.id) return inserted.rows[0].id;
    const existing = await this.db.query<{ id: string }>(
      `SELECT id FROM research_scan_summaries
        WHERE space_id=$1 AND workflow_id=$2 AND scan_key=$3`,
      [input.spaceId, input.workflowId, input.scanKey],
    );
    return existing.rows[0]?.id ?? null;
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
