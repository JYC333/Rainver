import { composeServerDatabaseReadAuthority } from "./databaseReadAuthority.js";
import { settleRunBehindJob } from "../modules/runs/jobSettlement.js";
import { registerInformationAlertDispatch } from "../modules/informationCenter/alerts/dispatch.js";
import { registerPersonalRelease } from "../modules/agents/personalConversationQueue.js";
import { registerProjectNotificationDelivery } from "../modules/notifications/projectDeliveryWorker.js";
import {registerResearchEvaluationJob} from '../modules/research/evaluationJob.js';
import {registerActivityUploadJob} from '../modules/activity/uploadOperation.js';
import {registerActivitySummaryJob} from '../modules/activity/summaryOperation.js';
import {registerDigestBackfillJobs} from '../modules/informationDigest/backfillOperations.js';
import {registerAutomationFireJob} from '../modules/automations/fireRequests.js';
import {registerSkillSourceJob} from '../modules/skills/sourceRequests.js';
import {registerRuntimeContextPreviewJob} from '../modules/runtimeContext/previewRequests.js';
import {registerContentRetrievalJob} from '../modules/retrieval/contentRequests.js';
import {registerReaderWriteJob} from '../modules/reader/writeJob.js';
import {registerReaderQuestionJob} from '../modules/reader/questionRun.js';
import { registerReaderFileContributions } from '../modules/reader/fileContributions.js';
import { registerDevelopmentVerificationJob } from "../modules/projectFolders/developmentVerification.js";
import {registerExecutionWorkspaceJobs} from "../modules/hosts/executionWorkspaceJobs.js";
import { registerCodePatchDecisionHandler } from '../modules/projectFolders/codePatchDecision.js';
import {registerProjectFolderForgetHandler} from '../modules/projectFolders/forgetWorkspaceJob.js';
import {registerProjectFolderIoHandler} from '../modules/projectFolders/ioWorker.js';
import {registerHostCommandHandler} from '../modules/hosts/hostCommandWorker.js';
import {registerSystemCommandHandler} from '../modules/systemCommands/worker.js';
import {registerPluginScopeCleanupHandler} from '../modules/plugins/lifecycle.js';
import { registerBundleDecisionHandler } from '../modules/evolution/bundleDecisionJob.js';
import {registerRunProposalPublication} from '../modules/runs/proposalPublicationJob.js';
import {registerProjectReadingJobs} from '../modules/informationDigest/index.js';
import { bindReadingRunAuthority } from "../modules/runtimeContext/readingReadLocks.js";
import { lockReadingRunAuthority } from "./readingReadLocks.js";
import {registerRevisionProviderRuns,registerReadingProviderReconciliation} from "../modules/prompts/index.js";
import {registerSourceGoalJob} from '../modules/sources/goals/worker.js';
import {registerGmailMailboxSyncJob} from '../modules/sources/gmail/gmailSyncJob.js';
import { registerMonitoringJob } from "../modules/projects/monitoring/worker.js";
import type { ServerConfig } from "../config.js";
import { JobDeferredError, JobHandlerRegistry } from "../modules/jobs/handlerRegistry.js";
import { registerAgentRunHandler } from "../modules/runs/agentRunHandler.js";
import { registerProviderTaskRunHandler } from "../modules/runs/providerTaskRunHandler.js";
import { registerPublicSummaryDraftRuns } from "../modules/projects/publicSummaryDraftOperation.js";
import { registerConsolidationRuns } from "../modules/projectWorkDocs/consolidation.js";
import { registerBackfillRuns } from "../modules/projectWorkDocs/backfill.js";
import { registerProjectWorkDocsJobs } from "../modules/projectWorkDocs/reconcile.js";
import { registerPluginNoteDraftRuns } from "../modules/knowledge/noteDraftOperations.js";
import { registerImportedHistoryExtractionJob } from "../modules/importedSessions/extractionOperation.js";
import { registerProjectSummaryBriefJob } from "../modules/projects/summaryBriefOperation.js";
import { registerSourceRetrievalJob } from "../modules/sources/retrievalOperations.js";
import { registerMemoryConsolidationHandler } from "../modules/activity/consolidationJob.js";
import { registerContentVerificationJob, registerFileCopyJob, registerFileCoverJob, registerFileImportJob } from "../modules/files/index.js";
import { registerFileVerificationJob } from "../modules/files/verification.js";
import { registerDailyCaptureReportHandler } from "../modules/dailyReports/jobHandler.js";
import { registerSourceItemFiles } from "../modules/sources/originalFiles.js";
import { lockSourceRetrievalRelease } from "../modules/sources/retrievalReleaseLocks.js";
import { registerProjectDocumentFiles } from "../modules/artifacts/documentFiles.js";
import { importableArtifacts } from "../modules/artifacts/fileImport.js";
import { fetchLargePdf } from "../modules/sources/linkDownload.js";
import { registerSourceExtractionHandler } from "../modules/sources/extractionJob.js";
import { registerSourcePostProcessingHandler } from "../modules/sources/postProcessing/job.js";
import { registerSourceAnnotationHandler } from "../modules/sourceAnnotation/index.js";
import { registerRetrievalEmbeddingHandler } from "../modules/retrieval/embedding/job.js";
import { registerRetrievalReindexJob } from "../modules/retrieval/reindexJob.js";
import { knowledgeRetrievalRegistry } from "../modules/knowledge/retrievalAdapter.js";
import { memoryRetrievalRegistry } from "../modules/memory/retrievalAdapter.js";
import { sourceRetrievalRegistry } from "../modules/sources/retrievalAdapter.js";
import type { PluginHost } from "../modules/plugins/host/index.js";
import {
  INSTANCE_UPDATE_PENDING,
  instanceUpdatePending,
  UNATTENDED_RUN_JOB_TYPES,
} from "../modules/deployment/drainAdmission.js";
import { registerEvaluationHarnessHandler } from "../modules/evolution/evaluationJob.js";
import { registerProjectResearchHandler } from "../modules/projectResearch/index.js";
import { registerKnowledgeExtractionHandler } from "../modules/knowledgePromotion/extractionJob.js";
import { registerExperimentReconcileHandler } from "../modules/experiments/reconcileJob.js";
import { registerTaskBranchJobHandlers } from "../modules/hosts/taskBranchJobs.js";
import { registerTaskMergeHandler } from "./taskMergeHandler.js";
import { TaskMergeResolutionDispatcher } from "../modules/tasks/mergeResolution.js";
import { registerRoomConversationTitleHandler } from "../modules/rooms/conversationTitleJob.js";
import { registerRunLiveInputWakeHandler } from "../modules/agentGroups/personInputWakeJob.js";
import { registerRoomDelegationCompletionRetryHandler } from "../modules/agentGroups/delegationCompletionRetryJob.js";
import { registerRoomDiscussionAdvanceRetryHandler } from "../modules/rooms/discussionAdvanceRetryJob.js";
import { registerRoomQueuedMessageReleaseHandler } from "../modules/rooms/queuedMessageReleaseJob.js";
import { registerRoomAgentWorkspaceRestoreHandler } from "../modules/rooms/workspaceRestoreJob.js";
import { registerRunLiveInputDeliveryHandler } from "../modules/runs/liveInputService.js";
import { registerAgentGroupResumeWakeHandler } from "../modules/agentGroups/resumeWakeJob.js";
import { registerResearchAcquisitionPipelineHandler } from "../modules/projectResearch/pipeline/researchAcquisitionPipelineJob.js";
import { registerResearchOperationFailureNotifyHandler } from "../modules/projectResearch/pipeline/researchOperationFailureNotifyJob.js";
import { registerResearchOperationCancelHandler } from "../modules/projectResearch/pipeline/researchOperationCancelJob.js";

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
    registry.wrap(jobType, (handler) => async (job, signal) => {
      if (await instanceUpdatePending(config)) {
        throw new JobDeferredError(INSTANCE_UPDATE_PENDING, 30_000);
      }
      return handler(job, signal);
    });
  }
}

const coreJobTypeSnapshots = new WeakMap<ServerConfig, readonly string[]>();

function registerCoreJobHandlers(config: ServerConfig, registry: JobHandlerRegistry): void {
  registerProjectNotificationDelivery(registry, config);
  registerInformationAlertDispatch(registry, config);
  registerSourceGoalJob(registry,config);
  registerGmailMailboxSyncJob(registry,config);
  registerProjectReadingJobs(registry,config);
  registerDigestBackfillJobs(registry,config);
  registerActivitySummaryJob(registry,config);
  registerActivityUploadJob(registry,config);
  registerAgentRunHandler(registry, config, settleRunBehindJob);
  registerRunProposalPublication(registry,config);
  registerReadingProviderReconciliation(registry,config,lockReadingRunAuthority);
  registry.registerWorkerSetup(() => registerRevisionProviderRuns(lockReadingRunAuthority));
  registerProviderTaskRunHandler(registry, config);
  registry.registerWorkerSetup(() => registerPublicSummaryDraftRuns(config));
  registry.registerWorkerSetup(registerConsolidationRuns);
  registry.registerWorkerSetup(registerBackfillRuns);
  registerProjectWorkDocsJobs(registry, config);
  registry.registerWorkerSetup(registerPluginNoteDraftRuns);
  registerImportedHistoryExtractionJob(registry, config);
  registerProjectSummaryBriefJob(registry, config);
  registerSourceRetrievalJob(registry, config);
  registerContentRetrievalJob(registry, config);
  registerRuntimeContextPreviewJob(registry, config);
  registerSkillSourceJob(registry,config);
  registerAutomationFireJob(registry,config);
  registerReaderWriteJob(registry, config);
  registerReaderQuestionJob(registry, config);
  registerMemoryConsolidationHandler(registry, config);
  registerDailyCaptureReportHandler(registry, config, settleRunBehindJob);
  registerFileVerificationJob(registry, config);
  registerContentVerificationJob(registry, config);
  registry.registerWorkerSetup(registerSourceItemFiles);
  registry.registerWorkerSetup(registerProjectDocumentFiles);
  registry.registerWorkerSetup(registerReaderFileContributions);
  registerFileCoverJob(registry, config);
  registerFileCopyJob(registry, config, lockSourceRetrievalRelease);
  registerFileImportJob(registry, config, lockSourceRetrievalRelease, { fetchLink: fetchLargePdf(), artifacts: importableArtifacts });
  registerMonitoringJob(registry, config);
  registerSourceExtractionHandler(registry, config);
  registerSourcePostProcessingHandler(registry, config);
  registerSourceAnnotationHandler(registry, config);
  registerRetrievalEmbeddingHandler(registry, config);
  registerRetrievalReindexJob(registry, config, "knowledge", knowledgeRetrievalRegistry);
  registerRetrievalReindexJob(registry, config, "memory", memoryRetrievalRegistry);
  registerRetrievalReindexJob(registry, config, "source", sourceRetrievalRegistry);
  registerEvaluationHarnessHandler(registry, config);
  registerBundleDecisionHandler(registry,config);
  registerCodePatchDecisionHandler(registry,config);
  registerResearchEvaluationJob(registry, config, settleRunBehindJob);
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
  registerRunLiveInputWakeHandler(registry, config);
  registerAgentGroupResumeWakeHandler(registry, config);
  registerResearchAcquisitionPipelineHandler(registry, config);
  registerResearchOperationFailureNotifyHandler(registry, config);
  registerResearchOperationCancelHandler(registry, config);
  registerProjectFolderForgetHandler(registry, config);
  registerProjectFolderIoHandler(registry, config);
  registerHostCommandHandler(registry, config);
  registerSystemCommandHandler(registry, config);
  registerPluginScopeCleanupHandler(registry, config);
}

export function coreJobHandlerTypes(config: ServerConfig): readonly string[] {
  const snapshot = coreJobTypeSnapshots.get(config);
  if (snapshot) return snapshot;

  // HTTP-only entries derive a snapshot from the same core registrations.
  const catalog = new JobHandlerRegistry("catalog");
  registerCoreJobHandlers(config, catalog);
  const types = Object.freeze(catalog.registeredJobTypes());
  coreJobTypeSnapshots.set(config, types);
  return types;
}

export function assembleJobHandlerRegistry(
  config: ServerConfig,
  pluginHost?: PluginHost,
): JobHandlerRegistry {
  if (config.databaseUrl) composeServerDatabaseReadAuthority(config.databaseUrl);
  bindReadingRunAuthority(config, lockReadingRunAuthority);
  const registry = new JobHandlerRegistry();
  registerCoreJobHandlers(config, registry);
  coreJobTypeSnapshots.set(config, Object.freeze(registry.registeredJobTypes()));
  // Plugin-contributed job handlers (enablement-gated by the host context).
  pluginHost?.applyJobHandlers(registry);
  deferWhileInstanceUpdates(config, registry);
  return registry;
}
