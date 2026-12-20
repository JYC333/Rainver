import { registerInformationAlertDispatch } from "../informationCenter/alerts/dispatch.js";
import { registerPersonalRelease } from "../agents/personalConversationQueue.js";
import { DEVELOPMENT_VERIFICATION_JOB } from "@rainver/protocol";
import { registerProjectNotificationDelivery } from "../notifications/projectDelivery.js";
import {registerResearchEvaluationJob} from '../research/evaluationJob.js';
import {registerActivityUploadJob} from '../activity/uploadOperation.js';
import {registerActivitySummaryJob} from '../activity/summaryOperation.js';
import {registerDigestBackfillJobs} from '../informationDigest/backfillOperations.js';
import {registerAutomationFireJob} from '../automations/fireRequests.js';
import {registerSkillSourceJob} from '../skills/sourceRequests.js';
import {registerRuntimeContextPreviewJob} from '../runtimeContext/previewRequests.js';
import {registerContentRetrievalJob} from '../retrieval/contentRequests.js';
import {registerReaderWriteJob} from '../reader/writeJob.js';
import { registerDevelopmentVerificationJob } from "../projectFolders/developmentVerification.js";
import {registerExecutionWorkspaceJobs} from "../hosts/executionWorkspaceJobs.js";

import {registerCodePatchDecisionHandler,recoverCodePatchDecisions} from '../projectFolders/codePatchDecision.js';
import {registerProjectFolderForgetHandler} from '../projectFolders/forgetWorkspaceJob.js';
import {registerProjectFolderIoHandler} from '../projectFolders/ioWorker.js';
import {registerHostCommandHandler} from '../hosts/hostCommandWorker.js';
import {registerSystemCommandHandler} from '../systemCommands/worker.js';
import {registerPluginScopeCleanupHandler} from '../plugins/lifecycle.js';
import {registerBundleDecisionHandler,recoverBundleDecisionJobs} from '../evolution/bundleDecisionJob.js';
import {registerRunProposalPublication} from '../runs/proposalPublicationJob.js';
import {registerProjectReadingJobs} from '../informationDigest/index.js';
import {registerRevisionProviderRuns,registerReadingProviderReconciliation} from "../prompts/index.js";
import {registerSourceGoalJob} from '../sources/goals/worker.js';
import {registerGmailMailboxSyncJob} from '../sources/gmail/gmailSyncJob.js';
import { registerMonitoringJob } from "../projects/monitoring/worker.js";
import { randomUUID } from "node:crypto";
import type { ServerConfig } from "../../config.js";
import { JobDeferredError, JobHandlerRegistry } from "./handlerRegistry.js";
import { PgJobQueueRepository } from "./repository.js";
import { JobWorker } from "./worker.js";
import { runJobWorkerPool, startJobWorkerLoops } from "./workerPool.js";
import { RunRecoveryLoop } from "./runRecoveryLoop.js";
import { RunRecoveryService } from "../runs/recovery.js";
import { registerAgentRunHandler } from "../runs/agentRunHandler.js";
import { registerProviderTaskRunHandler } from "../runs/providerTaskRunHandler.js";
import { settleAbandonedQuestionRefineTurns } from "../projectResearch/questionRefineService.js";
import { getDbPool } from "../../db/pool.js";
import { registerPublicSummaryDraftRuns } from "../projects/publicSummaryDraftOperation.js";
import { registerPluginNoteDraftRuns } from "../plugins/noteDraftPort.js";
import { registerImportedHistoryExtractionJob } from "../importedSessions/extractionOperation.js";
import { registerProjectSummaryBriefJob } from "../projects/summaryBriefOperation.js";
import { registerSourceRetrievalJob } from "../sources/retrievalOperations.js";
import { registerMemoryConsolidationHandler } from "../activity/consolidationJob.js";
import { registerDailyCaptureReportHandler } from "../dailyReports/jobHandler.js";
import { registerSourceExtractionHandler } from "../sources/extractionJob.js";
import { registerSourcePostProcessingHandler } from "../sources/postProcessing/job.js";
import { registerSourceAnnotationHandler } from "../sourceAnnotation/index.js";
import { registerRetrievalEmbeddingHandler } from "../retrieval/embedding/job.js";
import type { PluginHost } from "../plugins/host/index.js";
import {
  INSTANCE_UPDATE_PENDING,
  instanceUpdatePending,
  UNATTENDED_RUN_JOB_TYPES,
} from "../deployment/drainAdmission.js";
import { OperationalAlertService } from "../notifications/operationalAlerts.js";
import { registerEvaluationHarnessHandler } from "../evolution/evaluationJob.js";
import { registerProjectResearchHandler } from "../projectResearch/index.js";
import { registerKnowledgeExtractionHandler } from "../knowledgePromotion/extractionJob.js";
import { registerExperimentReconcileHandler } from "../experiments/reconcileJob.js";
import { registerTaskBranchJobHandlers } from "../hosts/taskBranchJobs.js";
import { registerTaskMergeHandler } from "../hosts/taskMerges.js";
import { TaskMergeResolutionDispatcher } from "../tasks/mergeResolution.js";
import { registerRoomConversationTitleHandler } from "../rooms/conversationTitleJob.js";
import { registerRoomDelegationCompletionRetryHandler } from "../agentGroups/delegationCompletionRetryJob.js";
import { registerRoomDiscussionAdvanceRetryHandler } from "../rooms/discussionAdvanceRetryJob.js";
import { registerRoomQueuedMessageReleaseHandler } from "../rooms/queuedMessageReleaseJob.js";
import { registerRoomAgentWorkspaceRestoreHandler } from "../rooms/workspaceRestoreJob.js";
import { registerRunLiveInputDeliveryHandler, settleOrphanedRunLiveInputs } from "../runs/liveInputService.js";
import { retryPendingArchivesForConnectedHosts } from "../hosts/managedWorkspaceArchiveRecovery.js";
import { registerAgentGroupResumeWakeHandler } from "../agentGroups/resumeWakeJob.js";
import { registerResearchAcquisitionPipelineHandler } from "../projectResearch/pipeline/researchAcquisitionPipelineJob.js";
import { registerResearchOperationFailureNotifyHandler } from "../projectResearch/pipeline/researchOperationFailureNotifyJob.js";
import { registerResearchOperationCancelHandler } from "../projectResearch/pipeline/researchOperationCancelJob.js";

const POLL_INTERVAL_MS = 1_000;
/**
 * An enqueue inside a caller's transaction wakes this loop before its `COMMIT`
 * makes the row visible, so a woken claim can still come back idle. Re-check
 * once after a short wait instead of dropping straight back to the full poll
 * interval — the commit lands within microseconds of the insert in every
 * current call path. It doubles as the floor on how often a wake can drive a
 * claim query, so a burst of enqueues cannot spin this loop.
 */
const POST_WAKE_RECHECK_MS = 25;
const RECLAIM_INTERVAL_MS = 120_000;
/** A recovery pass running this long is reported (not abandoned): a hung step would otherwise be silent. */
const RECOVERY_STALL_MS = 10 * 60_000;
// Keep the shared worker lease conservative for every job family. Individual
// adapters own their execution deadlines and cancellation; a Research-specific
// latency requirement must not shorten the global orphan-reclaim boundary.
const STUCK_AFTER_SECONDS = 600;

interface JobsWorkerLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface JobsWorkerHandle {
  worker_id: string;
  registry: JobHandlerRegistry;
  queue: PgJobQueueRepository;
  stop(): Promise<void>;
}

/**
 * ADR 0020 section 4: while an instance update is queued or draining, a job
 * family that would start an unattended Run waits instead. `deferJob` returns
 * the attempt, so nothing fails for this and the work runs after the update.
 */
function deferWhileInstanceUpdates(config: ServerConfig, registry: JobHandlerRegistry): void {
  // The wrapped handlers register only with a database, and so does the
  // predicate they consult. `wrap` throws on a job type nobody registered, so
  // the gate cannot silently fail to apply.
  if (!config.databaseUrl) return;
  for (const jobType of UNATTENDED_RUN_JOB_TYPES) {
    registry.wrap(jobType, (handler) => async (job) => {
      if (await instanceUpdatePending(config)) {
        throw new JobDeferredError(INSTANCE_UPDATE_PENDING, 30_000);
      }
      return handler(job);
    });
  }
}

export function buildJobHandlerRegistry(
  config: ServerConfig,
  pluginHost?: PluginHost,
): JobHandlerRegistry {
  const registry = new JobHandlerRegistry();
  registerProjectNotificationDelivery(registry, config);
  registerInformationAlertDispatch(registry, config);
  registerSourceGoalJob(registry,config);
  registerGmailMailboxSyncJob(registry,config);
  registerProjectReadingJobs(registry,config);
  registerDigestBackfillJobs(registry,config);
  registerActivitySummaryJob(registry,config);
  registerActivityUploadJob(registry,config);
  registerAgentRunHandler(registry, config);
  registerRunProposalPublication(registry,config);
  registerReadingProviderReconciliation(registry,config);
  registerRevisionProviderRuns();
  registerProviderTaskRunHandler(registry, config);
  registerPublicSummaryDraftRuns(config);
  registerPluginNoteDraftRuns();
  registerImportedHistoryExtractionJob(registry, config);
  registerProjectSummaryBriefJob(registry, config);
  registerSourceRetrievalJob(registry, config);
  registerContentRetrievalJob(registry, config);
  registerRuntimeContextPreviewJob(registry, config);
  registerSkillSourceJob(registry,config);
  registerAutomationFireJob(registry,config);
  registerReaderWriteJob(registry, config);
  registerMemoryConsolidationHandler(registry, config);
  registerDailyCaptureReportHandler(registry, config);
  registerMonitoringJob(registry, config);
  registerSourceExtractionHandler(registry, config);
  registerSourcePostProcessingHandler(registry, config);
  registerSourceAnnotationHandler(registry, config);
  registerRetrievalEmbeddingHandler(registry, config);
  registerEvaluationHarnessHandler(registry, config);
  registerBundleDecisionHandler(registry,config);
  registerCodePatchDecisionHandler(registry,config);
  registerResearchEvaluationJob(registry, config);
  registerProjectResearchHandler(registry, config);
  registerKnowledgeExtractionHandler(registry, config);
  registerExperimentReconcileHandler(registry, config);
  registerExecutionWorkspaceJobs(registry,config);
  registerDevelopmentVerificationJob(registry, config);
  registerTaskBranchJobHandlers(registry, config);
  registerTaskMergeHandler(registry, config, { resolver: new TaskMergeResolutionDispatcher(config) });
  registerRoomConversationTitleHandler(registry, config);
  registerRoomDelegationCompletionRetryHandler(registry, config);
  registerRoomDiscussionAdvanceRetryHandler(registry, config);
  registerRoomQueuedMessageReleaseHandler(registry, config);
  registerPersonalRelease(registry, config);
  registerRoomAgentWorkspaceRestoreHandler(registry, config);
  registerRunLiveInputDeliveryHandler(registry, config);
  registerAgentGroupResumeWakeHandler(registry, config);
  registerResearchAcquisitionPipelineHandler(registry, config);
  registerResearchOperationFailureNotifyHandler(registry, config);
  registerResearchOperationCancelHandler(registry, config);
  registerProjectFolderForgetHandler(registry, config);
  registerProjectFolderIoHandler(registry, config);
  registerHostCommandHandler(registry, config);
  registerSystemCommandHandler(registry, config);
  registerPluginScopeCleanupHandler(registry, config);
  // Plugin-contributed job handlers (enablement-gated by the host context).
  pluginHost?.applyJobHandlers(registry);
  deferWhileInstanceUpdates(config, registry);
  return registry;
}

export function startJobsWorker(
  config: ServerConfig,
  log?: JobsWorkerLogger,
  pluginHost?: PluginHost,
): JobsWorkerHandle | null {
  if (!config.databaseUrl) return null;

  const queue = PgJobQueueRepository.fromConfig(config);
  const registry = buildJobHandlerRegistry(config, pluginHost);
  const claimableJobTypes = registry.registeredJobTypes();
  if (claimableJobTypes.length === 0) {
    throw new Error("Job worker started with zero registered handlers");
  }

  const workerId = `ts-job-worker:${randomUUID()}`;
  const alerts = OperationalAlertService.fromConfig(config);
  const ordinaryTypes = claimableJobTypes.filter(type => type !== DEVELOPMENT_VERIFICATION_JOB);
  const workers = Array.from({ length: config.jobsWorkerConcurrency }, (_, index) => new JobWorker(
    queue, registry, `${workerId}:${index}`, ordinaryTypes, undefined, alerts,
  ));
  // An active Agent Run occupies an ordinary lane while it polls its check.
  // Give verification one lane even when every ordinary lane is occupied.
  workers.push(new JobWorker(queue, registry, `${workerId}:verification`, [DEVELOPMENT_VERIFICATION_JOB], undefined, alerts));

  const lifecycle = new RunRecoveryService(config);
  const recovery = new RunRecoveryLoop(async () => {
    // Reclaim and lifecycle replay are independent: a reclaim error still lets the replay run.
    try {
      const reclaimed = await workers[0]!.reclaimStuckJobs(STUCK_AFTER_SECONDS);
      if (reclaimed > 0) log?.warn(`[jobs-worker] reclaimed ${reclaimed} stuck job(s)`);
    } catch (error) {
      log?.error(`[jobs-worker] stuck job reclaim failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    await recoverCodePatchDecisions(config).catch(error=>log?.error(`[jobs-worker] code patch recovery failed: ${error instanceof Error?error.message:String(error)}`));
    await settleAbandonedQuestionRefineTurns(getDbPool(config.databaseUrl!)).catch(error=>log?.error(`[jobs-worker] question refine turn recovery failed: ${error instanceof Error?error.message:String(error)}`));
    await recoverBundleDecisionJobs(config).catch(error=>log?.error(`[jobs-worker] bundle decision recovery failed: ${error instanceof Error?error.message:String(error)}`));
    await settleOrphanedRunLiveInputs(getDbPool(config.databaseUrl!),config).catch(error=>log?.error(`[jobs-worker] live input recovery failed: ${error instanceof Error?error.message:String(error)}`));
    await retryPendingArchivesForConnectedHosts(getDbPool(config.databaseUrl!)).catch(error=>log?.error(`[jobs-worker] host archive recovery failed: ${error instanceof Error?error.message:String(error)}`));
    await lifecycle.recover(log);
  }, RECLAIM_INTERVAL_MS, error => log?.error(`[jobs-worker] recovery failed: ${error instanceof Error ? error.message : String(error)}`), {
    afterMs: RECOVERY_STALL_MS,
    report: elapsedMs => log?.error(`[jobs-worker] recovery pass still running after ${Math.round(elapsedMs / 1000)}s; next pass waits for it (last completed ${recovery.lastCompletedAt?.toISOString() ?? "never"})`),
  });

  log?.info(`[jobs-worker] started (${workerId}) lanes=${workers.length} types=${claimableJobTypes.join(",")}`);
  const stop = startJobWorkerLoops(async stopped => {
    await runJobWorkerPool(workers, {
      stopped,
      pollIntervalMs: POLL_INTERVAL_MS,
      postWakeRecheckMs: POST_WAKE_RECHECK_MS,
      log,
    });
    log?.info(`[jobs-worker] stopped (${workerId})`);
  }, recovery);

  return {
    worker_id: workerId,
    registry,
    queue,
    stop,
  };
}
