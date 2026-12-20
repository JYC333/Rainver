import { noteOrganizerRegistration } from "../../knowledge/noteOrganizerOperation.js";
import { browserInteractionRegistration, browserPageRegistration } from "../../runs/browserPageOperation.js";
import {accountOperationRegistrations} from '../../auth/accountOperations.js';
import {daemonWorkspaceRegistrations} from '../../hosts/workspaceOperations.js';
import {contextOpsRegistrations} from '../../contextOps/operations.js';
import {researchEvaluationRegistrations} from '../../research/evaluationOperations.js';
import {researchStrategyRegistrations} from '../../research/strategyOperations.js';
import {attentionRegistrations} from '../../agentAttention/operations.js';
import {informationCenterRegistrations} from '../../informationCenter/operations.js';
import {informationLibraryRegistrations} from '../../informationCenter/library/operations.js';
import {informationRecommendationRegistrations} from '../../informationCenter/recommendation/operations.js';
import {informationAlertRegistrations} from '../../informationCenter/alerts/operations.js';
import {personalMemoryGrantRegistrations} from '../../personalMemoryGrants/operations.js';
import {pluginDataAccessRegistrations} from '../../plugins/dataGrantOperations.js';
import {pluginProjectBindingRegistrations} from '../../plugins/projectBindingOperations.js';
import {captureFilingRegistration} from '../../captureFiling/operations.js';
import {personalRetrievalRegistrations,egressNotificationRegistration} from '../../crossSpaceRetrieval/operations.js';
import {learningRegistrations} from '../../learning/operations.js';
import { calendarRegistrations } from "../../calendar/operations.js";
import {focusAreaRegistrations} from '../../focusAreas/operations.js';
import {graphViewStateRegistration} from '../../graph/operations.js';
import {dailyReportRunRegistration} from '../../dailyReports/runOperation.js';
import {captureRelocationRegistration} from '../../capture/relocationOperation.js';
import {activitySummaryRegistration} from '../../activity/summaryOperation.js';
import {documentUploadRegistration} from '../../artifacts/documentUpload.js';
import {activityUploadRegistration} from '../../activity/uploadOperation.js';
import {activityCreateRegistration} from '../../activity/createOperation.js';
import {captureCreateRegistration} from '../../capture/createOperation.js';
import {dailyCaptureSettingsRegistrations} from '../../dailyReports/operations.js';
import {activityStatusRegistrations} from '../../activity/operations.js';
import {briefingHighlightRegistrations} from '../../informationDigest/briefing/highlightOperations.js';
import {digestBackfillRegistrations} from '../../informationDigest/backfillOperations.js';
import {personalBriefingRequestRegistration} from '../../informationDigest/briefing/requestOperation.js';
import {briefingCancelRegistrations,projectBriefingRequestRegistration} from '../../informationDigest/briefing/operations.js';
import { briefingSettingsRegistrations } from '../../informationDigest/briefing/settingsOperations.js';
import { serendipityFeedbackRegistration } from '../../informationDigest/feedbackOperations.js';
import { interestRegistrations } from '../../interestProfile/operations.js';
import {compositionRetryRegistration} from '../../informationDigest/composition/operations.js';
import {annotationRetryRegistration} from '../../sourceAnnotation/operations.js';
import {deepReadingCancelRegistration,deepReadingStartRegistration} from '../../sources/deepReading/operations.js';
import { readingPreferenceRegistration, readingItemRegistrations } from '../../informationDigest/readingOperations.js';
import {bundleDecisionRegistrations} from '../../evolution/bundleOperations.js';
import {proposalApplyRegistrations,proposalRejectionRegistration,proposalConsentRegistration} from '../../proposals/operations.js';
import {automationFireRegistration} from '../../automations/fireRequests.js';
import {automationConfigurationRegistrations} from '../../automations/operations.js';
import {authorizationRequestRegistrations} from '../../policy/authorizationRequestOperations.js';
import {skillSourceRegistrations} from '../../skills/sourceRequests.js';
import {skillLocalRegistrations} from '../../skills/operations.js';
import {publicationRegistrations} from '../../publications/operations.js';
import {evolutionAssetOperationRegistrations} from '../../evolution/assetOperations.js';
import {promptOperationRegistrations} from '../../prompts/operations.js';
import {readingMethodOperationRegistrations} from '../../prompts/reading/operations.js';
import {runtimeContextPreviewRegistration} from '../../runtimeContext/previewRequests.js';
import {runtimeContextPolicyResolveRegistration} from '../../policy/runtimeContextOperations.js';
import {runtimeContextOperationRegistrations} from '../../runtimeContext/operations.js';
import {runtimeContextPolicyOperationRegistration} from '../../policy/runtimeContextOperations.js';
import {evolutionOperationRegistrations} from '../../evolution/operations.js';
import {spaceOperationRegistrations} from '../../spaces/operations.js';
import {contentAccessRegistrations} from '../../contentAccess/operations.js';
import {contentRetrievalRegistrations} from '../../retrieval/contentRequests.js';
import {academicRegistrations} from '../../academic/operations.js';
import {memoryHumanRegistrations} from '../../memory/humanOperations.js';
import {retrievalFeedbackReindexRegistrations} from '../../retrieval/feedbackReindexOperations.js';
import {objectSchemaRegistrations} from '../../knowledge/objectSchemaOperations.js';
import {knowledgeProposalRegistrations} from '../../knowledge/proposalOperations.js';
import {relationRegistrations} from '../../relations/operations.js';
import {readerRegistrations} from '../../reader/operations.js';
import {researchExecutionRegistrations} from '../../projectResearch/executionOperations.js';
import {researchControlRegistrations} from '../../projectResearch/controlOperations.js';
import {researchAgentRegistrations} from '../../projectResearch/agentResearchOperations.js';
import {agentOperationRegistrations} from '../../agents/operations.js';
import {agentChatRegistrations} from '../../agents/chatOperations.js';
import {roomOperationRegistrations} from '../../rooms/operations.js';
import {agentGroupOperationRegistrations} from '../../agentGroups/operations.js';
import {runOperationRegistrations} from '../../runs/operations.js';
import {sessionOperationRegistrations} from '../../sessions/operations.js';
import {hostCommandRegistrations,hostDirectRegistrations} from '../../hosts/operations.js';
import {providerOperationRegistrations} from '../../providers/operations.js';
import {networkProfileOperationRegistrations} from '../../networkProfiles/operations.js';
import {acpAgentOperationRegistrations} from '../../acpAgents/operations.js';
import {pluginSettingsOperationRegistrations} from '../../plugins/settingsOperations.js';
import {systemSettingsOperationRegistrations} from '../../system/settingsOperations.js';
import {sourceCatalogOperationRegistrations} from '../../sources/sourceCatalogOperations.js';
import {deploymentOperationRegistrations} from '../../deployment/operations.js';
import {notificationOperationRegistrations} from '../../notifications/operations.js';
import {importedSessionRegistrations} from '../../importedSessions/operations.js';
import {researchAdhocRegistration} from '../../projectResearch/adhocOperation.js';
import {projectSourceProposalRegistrations} from '../../projects/sourceProposalOperations.js';
import {projectCorpusRegistrations} from '../../projects/corpusOperations.js';
import {inquiryAgentOperationRegistrations} from '../../inquiry/agentOperations.js';
import {projectFolderRegistrations} from '../../projectFolders/operations.js';
import {projectFolderIoRegistrations} from '../../projectFolders/ioOperations.js';
import {inquiryOperationRegistrations} from '../../inquiry/operations.js';
import {projectIngressRegistrations} from '../../projects/monitoring/operations.js';
import {projectIngressCommandRegistrations} from '../../projects/ingressOperations.js';
import {publicSummaryDraftRegistration} from '../../projects/publicSummaryDraftOperation.js';
import {importedHistoryExtractionRegistration} from '../../importedSessions/extractionOperation.js';
import {projectSummaryBriefRegistration} from '../../projects/summaryBriefOperation.js';
import {projectManagementRegistrations} from '../../projects/managementOperations.js';
import {projectAgentRegistrations} from '../../projects/projectAgentOperations.js';
import {experimentRegistrations} from '../../experiments/operations.js';
import {researchWorkspaceRegistrations} from '../../projectResearch/workspaceOperations.js';
import {knowledgeExtractionRegistration} from '../../knowledgePromotion/extractionOperation.js';
import { developmentVerificationRegistrations } from "../../projectFolders/developmentVerification.js";
import {workspaceOperationRegistrations} from "../../projectFolders/workspaceOperations.js";
import {knowledgeReviewRegistrations} from '../../knowledgePromotion/reviewOperations.js';
import {knowledgeObjectRegistrations} from '../../knowledge/knowledgeObjectOperations.js';
import {noteObjectRegistrations} from '../../knowledge/noteObjectOperations.js';
import {sourceProcessingRegistrations} from '../../sources/sourceProcessingOperations.js';
import {sourceChannelCreateRegistration} from '../../sources/sourceChannelCreateOperation.js';
import {noteControlRegistrations} from '../../knowledge/noteControlOperations.js';
import {noteLinkRegistrations} from '../../knowledge/noteLinkOperations.js';
import {sourceObjectRegistrations} from '../../sources/sourceObjectOperations.js';
import {libraryLinkRegistrations} from '../../sources/libraryLinks/saveOperation.js';
import {materialProcessingRegistrations} from '../../sources/materialProcessing/operations.js';
import {sourcePostProcessingRegistrations} from '../../sources/postProcessing/operations.js';
import {sourceRetrievalRegistrations} from '../../sources/retrievalOperations.js';
import {sourceRecipeRegistrations} from '../../sources/sourceRecipeOperations.js';
import {customSourceRegistrations} from '../../sources/customSources/operations.js';
import {sourceGoalRegistrations} from '../../sources/goals/operations.js';
import {noteTrashPurgeRegistration} from '../../knowledge/noteTrashPurgeOperation.js';
import {sourceMonitorRegistrations} from '../../sources/sourceMonitorOperations.js';
import {gmailAgentReadSettingRegistration,gmailConnectionRegistrations,gmailDigestRegistrations,gmailMonitorRegistrations,gmailSelectionRegistrations} from '../../sources/gmail/gmailOperations.js';
import {gmailAgentReadRegistration} from '../../sources/gmail/gmailAgentReadOperation.js';
import {gmailSummaryShareRegistration,gmailSummaryPreviewRegistration} from '../../sources/gmail/gmailSummaryShare.js';
import {gmailDigestReadRegistration} from '../../sources/gmail/gmailDigestReadOperation.js';
import {gmailDelegatedReadRegistration} from '../../sources/gmail/gmailDelegatedReadOperation.js';
import {gmailDelegationRevokeRegistration} from '../../sources/gmail/gmailOperations.js';
import {gmailApplicationExecutionRegistrations} from '../../sources/gmail/gmailApplicationExecution.js';
import {gmailMonitorCardChoiceRegistrations} from '../../sources/gmail/gmailMonitorCardChoice.js';
import {monitoringStatusMineRegistration} from '../../monitoringStatus/monitoringStatusTool.js';
import {scheduleControlRegistrations} from '../../monitoringStatus/scheduleControl.js';
import {scheduleRequestRegistrations} from '../../monitoringStatus/scheduleRequests.js';
import {gmailProjectApplicationUpdateRegistrations} from '../../sources/gmail/gmailProjectApplicationUpdates.js';
import {projectResourceRegistrations} from '../../projectResources/operations.js';
import {sourceRecipeCreateRegistration} from '../../sources/sourceRecipeCreateOperation.js';
import {sourceSubscriptionRegistrations} from '../../sources/sourceSubscriptionOperations.js';
import {projectSourceRegistrations} from '../../projects/projectSourceOperations.js';
import {threadCreationRegistrations} from '../../inquiry/threadCreationOperations.js';
import {taskLifecycleRegistrations} from '../../projectWork/taskLifecycleOperations.js';
import {taskSpacePlacementRegistration} from '../../projectWork/taskSpacePlacementOperation.js';
import {taskOperationRegistrations} from '../../tasks/operations.js';
import {planOperationRegistrations} from '../../plans/operations.js';
import {jobOperationRegistrations} from '../../jobs/operations.js';
import {sourceBackfillRegistrations} from '../../sources/sourceBackfillOperations.js';
import { boardOperationRegistrations } from '../../projectWork/boardOperations.js';
import { projectOperationRegistrations } from '../../projects/projectOperationOperations.js';
import { collaborationParticipantsRegistration } from '../../agentGroups/collaborationParticipantsOperation.js';
import { collaborationReadRegistration } from '../../agentGroups/collaborationReadOperation.js';
import { actionGrantRegistrations } from '../../policy/actionGrantOperations.js';
import { pluginOperations } from "../../plugins/operationRegistry.js";
import { researchCancelRegistration } from '../../projectResearch/researchCancelOperation.js';
import type { ServerConfig } from '../../../config.js';
import { dbPool } from '../../routeUtils/common.js';
import { loadSystemActionRegistry } from '../registry.js';
import { OperationExecutor } from './executor.js';
import { catalogRegistration } from './catalog.js';
const runtimes = new WeakMap<ServerConfig, Promise<OperationExecutor>>();
/** Composition-scoped, never Run-scoped. Registrations close over no caller. */
export function operationRuntime(config: ServerConfig): Promise<OperationExecutor> {
  let runtime = runtimes.get(config);
  if (!runtime) {
    runtime = loadSystemActionRegistry(config).then(definitions => new OperationExecutor(dbPool(config), config, [
      ...accountOperationRegistrations(definitions,config),
      ...daemonWorkspaceRegistrations(definitions,config),
      ...contextOpsRegistrations(definitions),
      ...researchEvaluationRegistrations(config,definitions),
      ...researchStrategyRegistrations(config,definitions),
      ...personalRetrievalRegistrations(definitions),
      ...attentionRegistrations(definitions),
      ...informationCenterRegistrations(definitions),
      ...informationLibraryRegistrations(definitions),
      ...informationRecommendationRegistrations(definitions),
      ...informationAlertRegistrations(definitions),
      noteOrganizerRegistration(definitions),
      ...personalMemoryGrantRegistrations(definitions),
      ...pluginDataAccessRegistrations(definitions,config),
      ...pluginProjectBindingRegistrations(definitions,config),
      captureFilingRegistration(definitions),
      egressNotificationRegistration(definitions),
      ...learningRegistrations(definitions),
      ...focusAreaRegistrations(definitions),
      ...calendarRegistrations(definitions),
      graphViewStateRegistration(definitions),
      dailyReportRunRegistration(definitions),
      ...dailyCaptureSettingsRegistrations(definitions),
      captureRelocationRegistration(definitions),
      activitySummaryRegistration(definitions),
      activityCreateRegistration(definitions),
      activityUploadRegistration(definitions),
      documentUploadRegistration(config, definitions),
      captureCreateRegistration(definitions),
      ...activityStatusRegistrations(definitions),
      ...briefingHighlightRegistrations(definitions),
      ...digestBackfillRegistrations(definitions),
      personalBriefingRequestRegistration(config,definitions),
      projectBriefingRequestRegistration(definitions),
      ...briefingCancelRegistrations(config,definitions),
      ...briefingSettingsRegistrations(definitions),
      serendipityFeedbackRegistration(definitions),
      ...interestRegistrations(config,definitions),
      compositionRetryRegistration(definitions),
      annotationRetryRegistration(config,definitions),
      deepReadingCancelRegistration(config,definitions),
      deepReadingStartRegistration(config,definitions),
      readingPreferenceRegistration(definitions),
      ...readingItemRegistrations(definitions),
      ...bundleDecisionRegistrations(config,definitions),
      ...proposalApplyRegistrations(config,definitions),
      proposalRejectionRegistration(config,definitions),
      proposalConsentRegistration(config,definitions),
      ...workspaceOperationRegistrations(definitions,config),
      ...developmentVerificationRegistrations(definitions),
      collaborationParticipantsRegistration(definitions),
      collaborationReadRegistration(definitions),
      catalogRegistration(config,definitions),
      ...threadCreationRegistrations(definitions),
      ...noteControlRegistrations(definitions),
      ...noteLinkRegistrations(definitions),
      ...sourceObjectRegistrations(config,definitions),
      ...libraryLinkRegistrations(config,definitions),
      ...materialProcessingRegistrations(config,definitions),
      ...sourcePostProcessingRegistrations(config,definitions),
      ...sourceRetrievalRegistrations(config,definitions),
      ...sourceRecipeRegistrations(config,definitions),
      ...customSourceRegistrations(config,definitions),
      ...sourceGoalRegistrations(config,definitions),
      noteTrashPurgeRegistration(definitions),
      ...noteObjectRegistrations(definitions, config),
      ...knowledgeObjectRegistrations(definitions),
      ...knowledgeProposalRegistrations(definitions),
      ...objectSchemaRegistrations(definitions),
      ...retrievalFeedbackReindexRegistrations(definitions),
      ...memoryHumanRegistrations(definitions,config),
      ...relationRegistrations(definitions),
      ...publicationRegistrations(definitions),
      ...automationConfigurationRegistrations(config,definitions),
      automationFireRegistration(config,definitions),
      ...skillLocalRegistrations(definitions,config),
      ...authorizationRequestRegistrations(definitions,config),
      ...skillSourceRegistrations(definitions,config),
      ...evolutionOperationRegistrations(definitions),
      ...runtimeContextOperationRegistrations(definitions),
      runtimeContextPolicyOperationRegistration(definitions),
      runtimeContextPolicyResolveRegistration(definitions),
      runtimeContextPreviewRegistration(definitions),
      ...evolutionAssetOperationRegistrations(definitions),
      ...promptOperationRegistrations(definitions),
      ...readingMethodOperationRegistrations(definitions,config),
      ...spaceOperationRegistrations(definitions,config),
      ...contentAccessRegistrations(definitions),
      ...readerRegistrations(definitions,config),
      ...academicRegistrations(definitions),
      ...contentRetrievalRegistrations(definitions),
      ...knowledgeReviewRegistrations(definitions),
      knowledgeExtractionRegistration(definitions),
      ...researchWorkspaceRegistrations(definitions,config),
      ...researchExecutionRegistrations(definitions,config),
      ...researchControlRegistrations(definitions,config),
      ...researchAgentRegistrations(definitions),
      ...agentOperationRegistrations(definitions,config),
      ...agentChatRegistrations(definitions,config),
      ...roomOperationRegistrations(definitions,config),
      ...agentGroupOperationRegistrations(definitions,config),
      ...runOperationRegistrations(definitions,config),
      ...sessionOperationRegistrations(definitions,config),
      ...hostCommandRegistrations(definitions,config),
      ...hostDirectRegistrations(definitions,config),
      ...providerOperationRegistrations(definitions,config),
      ...networkProfileOperationRegistrations(definitions,config),
      ...acpAgentOperationRegistrations(definitions,config),
      ...pluginSettingsOperationRegistrations(definitions,config),
      ...systemSettingsOperationRegistrations(definitions,config),
      ...sourceCatalogOperationRegistrations(definitions,config),
      ...deploymentOperationRegistrations(definitions,config),
      ...notificationOperationRegistrations(definitions,config),
      ...importedSessionRegistrations(definitions,config),
      researchAdhocRegistration(definitions,config),
      ...projectSourceProposalRegistrations(definitions,config),
      ...projectCorpusRegistrations(definitions),
      ...projectFolderRegistrations(definitions,config),
      ...projectFolderIoRegistrations(definitions,config),
      ...inquiryOperationRegistrations(definitions),
      ...inquiryAgentOperationRegistrations(definitions),
      ...projectIngressRegistrations(definitions,config),
      ...projectIngressCommandRegistrations(definitions,config),
      publicSummaryDraftRegistration(definitions,config),
      importedHistoryExtractionRegistration(definitions,config),
      projectSummaryBriefRegistration(definitions),
      ...projectManagementRegistrations(definitions,config),
      ...projectAgentRegistrations(definitions),
      ...experimentRegistrations(definitions),
      researchCancelRegistration(definitions),
      ...actionGrantRegistrations(config,definitions),
      ...projectOperationRegistrations(definitions),
      ...projectSourceRegistrations(definitions),
      ...boardOperationRegistrations(config,definitions),
      ...taskLifecycleRegistrations(config,definitions),
      taskSpacePlacementRegistration(config,definitions),
      ...taskOperationRegistrations(config,definitions),
      ...planOperationRegistrations(config,definitions),
      ...jobOperationRegistrations(config,definitions),
      ...sourceBackfillRegistrations(definitions),
      ...sourceSubscriptionRegistrations(config,definitions),
      ...sourceMonitorRegistrations(config,definitions),
      ...gmailConnectionRegistrations(definitions),
      ...gmailSelectionRegistrations(definitions),
      ...gmailMonitorRegistrations(definitions),
      ...gmailDigestRegistrations(definitions),
      gmailAgentReadSettingRegistration(definitions),
      browserPageRegistration(definitions),
      browserInteractionRegistration(definitions),
      gmailAgentReadRegistration(definitions,config),
      gmailDigestReadRegistration(definitions,config),
      gmailDelegatedReadRegistration(definitions,config),
      gmailDelegationRevokeRegistration(definitions),
      ...gmailApplicationExecutionRegistrations(definitions),
      ...gmailMonitorCardChoiceRegistrations(definitions),
      monitoringStatusMineRegistration(config,definitions),
      ...scheduleControlRegistrations(config,definitions),
      ...scheduleRequestRegistrations(config,definitions),
      ...gmailProjectApplicationUpdateRegistrations(definitions,config),
      ...projectResourceRegistrations(definitions,config),
      gmailSummaryShareRegistration(definitions),
      gmailSummaryPreviewRegistration(definitions),
      sourceRecipeCreateRegistration(config,definitions),
      sourceChannelCreateRegistration(config,definitions),
      ...sourceProcessingRegistrations(config,definitions),
      ...pluginOperations(config),
    ]));
    runtimes.set(config, runtime);
  }
  return runtime;
}
