import {executeSourceDispatch} from '../sourceDispatchExecution.js';
import type { ServerConfig } from "../../../config.js";
import { getDbPool } from "../../../db/pool.js";
import type { JobEnvelopeForHandler, JobHandlerRegistry } from "../../jobs/handlerRegistry.js";
import type { JobHandlerResult } from "../../jobs/handlerRegistry.js";
import { BoundSourceRuleChangedError } from "./commandErrors.js";
import { SourcePostProcessingService, type SourceOneOffIntent } from "./service.js";
import { ProjectResearchPipelineService } from "../../projectResearch/index.js";
import {
  isRetryableSourcePostProcessingFailure,
  sourcePostProcessingFailureCode,
} from "./recoveryService.js";
import {
  sourceProcessingRuleFingerprint,
  PgSourcePostProcessingRepository,
  SOURCE_POST_PROCESSING_EVENT_JOB_TYPE,
  type SourcePostProcessingTriggerType,
} from "./repository.js";

export function registerSourcePostProcessingHandler(
  registry: JobHandlerRegistry,
  config: ServerConfig,
): void {
  if (!config.databaseUrl) return;
  registry.register(SOURCE_POST_PROCESSING_EVENT_JOB_TYPE, async (job) =>
    handleSourcePostProcessingJob(job, config),
  );
}

async function handleSourcePostProcessingJob(
  job: JobEnvelopeForHandler,
  config: ServerConfig,
): Promise<JobHandlerResult> {
  const db = getDbPool(config.databaseUrl!);
  const service = new SourcePostProcessingService(db, config);
  if(job.payload.phase==='manual_dispatch'){
    const channel=stringValue(job.payload.source_channel_id),rule=stringValue(job.payload.rule_id),user=stringValue(job.payload.user_id);
    if(!channel||!rule||!user||user!==job.user_id)throw new Error('Invalid processing dispatch identity');
    return executeSourceDispatch(db,job,async()=>{
    const current=await new PgSourcePostProcessingRepository(db).getRule(job.space_id,rule);
    if(!current||current.source_channel_id!==channel||sourceProcessingRuleFingerprint(current)!==job.payload.expected_config_sha256)throw new Error('Source processing rule changed after dispatch');
    const identity={spaceId:job.space_id,userId:user};
    if(job.payload.mode==='drain'){const result=await service.drainRuleNow(identity,channel,rule,String(job.payload.expected_config_sha256));return {source_post_processing_run_ids:result.runs.map(r=>r.id),statuses:result.runs.map(r=>r.status),stopped_reason:result.stopped_reason,pending_item_count:result.pending_item_count,rule_id:rule};}
    const result=await service.runRuleNow(identity,channel,rule,String(job.payload.expected_config_sha256));return {source_post_processing_run_id:result.id,status:result.status,rule_id:rule};
    });
  }
  // A person's explicit decision rerun / deep analysis or one-off run: one
  // external attempt behind the start fence; authority is rechecked first.
  if(job.payload.phase==='manual_decision'||job.payload.phase==='manual_run_once'){
    const user=stringValue(job.payload.user_id);
    if(!user||user!==job.user_id)throw new Error('Invalid processing dispatch identity');
    const identity={spaceId:job.space_id,userId:user};
    return executeSourceDispatch(db,job,async()=>{
      if(job.payload.phase==='manual_decision'){
        const decision=stringValue(job.payload.decision_id),mode=job.payload.mode;
        if(!decision||(mode!=='rerun_item'&&mode!=='deep_analysis'))throw new Error('Invalid decision dispatch');
        const executionFingerprint = stringValue(job.payload.expected_rule_fingerprint);
        if (job.payload.expected_rule_fingerprint != null && !executionFingerprint) throw new Error("Invalid decision dispatch fingerprint");
        return service.executeDecisionDispatch(identity,decision,mode,String(job.payload.expected_config_sha256),job.job_id,executionFingerprint ?? undefined);
      }
      const run=await service.runOneOff(identity,job.payload.request as SourceOneOffIntent);
      // Identity and status only: the run's summary stays behind the Source run reader.
      return {source_post_processing_run_id:run.id,status:run.status,artifact_id:run.artifact_id,proposal_ids:run.proposal_ids};
    });
  }
  const phase = stringValue(job.payload.phase);
  const triggerType = stringValue(job.payload.trigger_type) as SourcePostProcessingTriggerType | null;
  const ruleId = stringValue(job.payload.rule_id);
  if (phase === "research_recovery") {
    const orchestrator = new ProjectResearchPipelineService(db, config);
    const operationId = stringValue(job.payload.recovery_for_operation_id);
    const channelId = stringValue(job.payload.source_channel_id);
    if (!operationId || !ruleId || !channelId) throw new Error("Incomplete research source recovery request");
    // The original operation is the Project authority for both existing and new jobs.
    const { rows: [operation] } = await db.query<{ project_id: string }>(
      `SELECT project_id FROM project_operations WHERE space_id=$1 AND id=$2 AND kind='research'`,
      [job.space_id, operationId],
    );
    if (!operation) return { status: "skipped", source_post_processing_run_id: null, rule_id: ruleId, phase };
    try {
      await orchestrator.onPostProcessingRecoveryStarted({ spaceId: job.space_id, operationId });
      const run = await service.runRuleForItems({
        spaceId: job.space_id,
        ruleId,
        itemIds: arrayValue(job.payload.source_item_ids),
        recoveryScope: { projectId: operation.project_id, channelId },
      }).catch(error => {
        if (error instanceof BoundSourceRuleChangedError) return null;
        throw error;
      });
      if (run?.status === "succeeded") {
        await orchestrator.onPostProcessingSucceeded({
          spaceId: job.space_id,
          projectId: run.project_id,
          sourcePostProcessingRunId: run.id,
          userId: run.triggered_by_user_id,
        });
      } else if (
        run?.status === "failed"
        && isRetryableSourcePostProcessingFailure(run)
        && job.attempts < job.max_attempts
      ) {
        const code = sourcePostProcessingFailureCode(run) ?? "transient_provider_error";
        throw new Error(
          `Transient source post-processing failure (${code}); retrying attempt ${job.attempts + 1} of ${job.max_attempts}`,
        );
      } else {
        await orchestrator.onPostProcessingRecoveryFinished({
          spaceId: job.space_id,
          operationId,
        });
      }
      return {
        source_post_processing_run_id: run?.id ?? null,
        status: run?.status ?? "skipped",
        rule_id: ruleId,
        phase,
      };
    } catch (error) {
      if (job.attempts >= job.max_attempts) {
        await orchestrator.onPostProcessingRecoveryFinished({
          spaceId: job.space_id,
          operationId,
        });
      }
      throw error;
    }
  }
  if (phase === "deep_analysis") {
    const sourceRunId = stringValue(job.payload.source_post_processing_run_id);
    const channelId = stringValue(job.payload.source_channel_id);
    const fingerprint = stringValue(job.payload.expected_rule_fingerprint);
    if (!ruleId || !sourceRunId || !channelId || (job.payload.expected_rule_fingerprint != null && !fingerprint)) {
      return { source_post_processing_run_id: null, status: "skipped", rule_id: ruleId, phase };
    }
    const itemIds = arrayValue(job.payload.source_item_ids);
    const run = await service.runDeepAnalysisForItems({
      spaceId: job.space_id,
      ruleId,
      itemIds,
      actorUserId: job.user_id,
      sourceRunId,
      followup: { channelId, fingerprint, queuedTrigger: job.payload.trigger_type },
    }).catch(error => {
      if (error instanceof BoundSourceRuleChangedError) return null;
      throw error;
    });
    return {
      source_post_processing_run_id: run?.id ?? null,
      status: run?.status ?? "skipped",
      rule_id: ruleId,
      phase,
    };
  }
  if (triggerType === "schedule" && ruleId) {
    const repo = new PgSourcePostProcessingRepository(db);
    const rule = await repo.getRule(job.space_id, ruleId);
    if (!rule) throw new Error("source_post_processing_event schedule payload references missing rule");
    const run = await service.fireScheduledRule(rule);
    if (!run) return { source_post_processing_run_id: null, status: "skipped", rule_id: rule.id, reason: "schedule_not_runnable" };
    if (run.status === "succeeded") {
      await new ProjectResearchPipelineService(db, config).onPostProcessingSucceeded({
        spaceId: job.space_id,
        projectId: run.project_id,
        sourcePostProcessingRunId: run.id,
        userId: run.triggered_by_user_id,
      });
    }
    return {
      source_post_processing_run_id: run.id,
      status: run.status,
      rule_id: rule.id,
    };
  }
  const sourceChannelId = stringValue(job.payload.source_channel_id);
  if (!sourceChannelId) {
    throw new Error("source_post_processing_event payload requires source_channel_id");
  }
  const result = await service.fireSourceEvent({
    spaceId: job.space_id,
    sourceChannelId,
    newItemCount: numberValue(job.payload.new_item_count) ?? 0,
  });
  for (const run of result.successful_runs) {
    await new ProjectResearchPipelineService(db, config).onPostProcessingSucceeded({
      spaceId: job.space_id,
      projectId: run.project_id,
      sourcePostProcessingRunId: run.run_id,
      userId: run.user_id,
    });
  }
  return result;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function arrayValue(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}
