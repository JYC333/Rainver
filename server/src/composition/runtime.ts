import { composeServerDatabaseReadAuthority } from "./databaseReadAuthority.js";
import { lockReadingRunAuthority } from "./readingReadLocks.js";
import { bindReadingRunAuthority } from "../modules/runtimeContext/readingReadLocks.js";
import { bindRoomDispatchRuntime } from "../modules/rooms/dispatchRuntime.js";
import { runSettlement } from "./runSettlement.js";
import { bindScanCompletionObserver } from "../modules/sources/scanCompletion.js";
import { assertWorkDocsRunDispatch } from "../modules/projectWorkDocs/agentDispatch.js";
import { assertReaderQuestionDispatch } from "../modules/reader/questionRun.js";
import { diagnoseNoteRecallTerms, noteRecallTask, recallNote } from "../modules/agents/noteRecall.js";
import type { ServerConfig } from "../config.js";
import { bindJobHandlerCatalog } from "../modules/jobs/handlerCatalog.js";
import { bindOperationRuntime } from "../modules/systemActions/operations/runtime.js";

import { bindProposalRuntime } from "../modules/proposals/applyRuntime.js";
import { pluginProposalContributor } from "../modules/plugins/proposalContributions.js";
import { pluginOperations } from "../modules/plugins/registry.js";
import { operationProposalService } from "../modules/systemActions/operations/approvals.js";
import { createDefaultConversationContinuationRegistry } from "./proposalContinuations.js";
import { createDefaultProposalApplierRegistry } from "./proposalAppliers.js";

import { bindRunExecutionPolicy } from "../modules/runs/executionPolicyRuntime.js";
import { settleGmailDigestRun } from "../modules/sources/gmail/gmailDigests.js";
import { gmailDigestRunAdmits } from "../modules/sources/gmail/gmailDigestRunAdmission.js";

/** Compose the same runtime ports for HTTP, a worker process or an embedded caller. */
export function composeServerRuntime(config: ServerConfig): void {
  if (config.databaseUrl) composeServerDatabaseReadAuthority(config.databaseUrl);
  bindReadingRunAuthority(config, lockReadingRunAuthority);
  bindRoomDispatchRuntime(config, {
    async projectGuidance(db, identity, projectId) {
      const { ProjectOverviewService } = await import("../modules/projects/overviewService.js");
      return new ProjectOverviewService(db).getGuidance(identity, projectId, "shared");
    },
    async prepareManager(pool, identity) {
      const { SpaceAssistantService } = await import("../modules/agents/spaceAssistantService.js");
      return SpaceAssistantService.prepareForRoomCreator(pool, config, identity);
    },
    async ensureManager(db, pool, ...args) {
      const { SpaceAssistantService } = await import("../modules/agents/spaceAssistantService.js");
      return new SpaceAssistantService(db, pool).ensureForRoomCreator(...args);
    },
    async groups(pool) {
      const { AgentGroupRunService } = await import("../modules/agentGroups/service.js");
      return new AgentGroupRunService(config, pool);
    },
  });
  bindScanCompletionObserver(config, async (db, input) => {
    const { ProjectResearchPipelineService } = await import("../modules/projectResearch/pipeline/researchPipelineService.js");
    await new ProjectResearchPipelineService(db, config).onSourceScanCompleted(input);
  });
  bindRunExecutionPolicy(config, {
    async prepareRoomResume(db, run, roomId) {
      const { prepareQueuedRoomResume } = await import("../modules/runs/roomResume.js");
      return prepareQueuedRoomResume(db, run, roomId, config);
    },
    async cancelRun(input) {
      const { buildRunOrchestration } = await import("../modules/runs/orchestrationFactory.js");
      return buildRunOrchestration(config).orchestration.cancelRun(input);
    },
    async assertSourceDispatch(run) {
      const { assertMaterialProcessingDispatch } = await import("../modules/sources/materialProcessing/dispatch.js");
      await assertMaterialProcessingDispatch(config, run);
    },
    async assertBriefingDispatch(run) {
      const { assertBriefingDispatch } = await import("../modules/informationDigest/briefing/settlement.js");
      await assertBriefingDispatch(config, run);
    },
    async assertReadingDispatch(run) {
      const { assertReadingDispatch } = await import("../modules/prompts/reading/dispatch.js");
      await assertReadingDispatch(config, run);
    },
    async assertKnowledgeExtractionDispatch(run) {
      const { assertKnowledgeExtractionDispatch } = await import("../modules/knowledgePromotion/extractionDispatch.js");
      await assertKnowledgeExtractionDispatch(config, run);
    },
    settlement: db => runSettlement(config, db),
    assertWorkDocsDispatch: assertWorkDocsRunDispatch,
    assertReaderQuestionDispatch: (db, run) => assertReaderQuestionDispatch(db, config, run),
    noteRecall: { task: noteRecallTask, diagnoseTerms: diagnoseNoteRecallTerms, recall: recallNote },
    admitGmailDigest: gmailDigestRunAdmits,
    settleGmailDigest: (db, run, reply, deliver) => settleGmailDigestRun(db, config, run, reply, deliver),
  });
  bindProposalRuntime(config, () => ({
    continuations: createDefaultConversationContinuationRegistry(),
    createApplyService(contributor) {
      const appliers = createDefaultProposalApplierRegistry(contributor ?? pluginProposalContributor(config));
      const operations = new Map(pluginOperations(config).map(operation => [operation.definition.id, operation]));
      // Even with no registered Operations, the hooks enforce the durable replay gate.
      return operationProposalService(config, appliers, operations);
    },
  }));
  bindOperationRuntime(config, async () => {
    const { assembleOperationExecutor } = await import("./operationRegistrations.js");
    return assembleOperationExecutor(config);
  });
  bindJobHandlerCatalog(config, async () => {
    const { coreJobHandlerTypes } = await import("./jobHandlers.js");
    // The instance-wide member catalog exposes core handlers. Plugin jobs
    // remain governed by the host and its scope-specific enablement checks.
    return coreJobHandlerTypes(config);
  });
}
