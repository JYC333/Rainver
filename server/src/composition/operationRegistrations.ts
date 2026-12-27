import { composeServerDatabaseReadAuthority } from "./databaseReadAuthority.js";
import { readingGeneratedVersionReadable } from "../modules/prompts/reading/generationAuthority.js";
import { assertReadingPromotion } from "../modules/prompts/reading/workspace.js";
import { settleRunBehindJob } from "../modules/runs/jobSettlement.js";
import { noteOrganizerRegistration } from "../modules/knowledge/noteOrganizerOperation.js";
import { browserInteractionRegistration, browserPageRegistration } from "../modules/runs/browserPageOperation.js";
import { releaseOnAuthorization } from "../modules/projectWorkDocs/documentSources.js";
import { setProjectResultRelease } from "../modules/sources/gmail/gmailProjectResults.js";
import { endProjectDataConsents } from "./projectConsentRevocation.js";
import {accountOperationRegistrations} from '../modules/auth/accountOperations.js';
import {daemonWorkspaceRegistrations} from '../modules/hosts/workspaceOperations.js';
import {contextOpsRegistrations} from '../modules/contextOps/operations.js';
import {researchEvaluationRegistrations} from '../modules/research/evaluationOperations.js';
import {researchStrategyRegistrations} from '../modules/research/strategyOperations.js';
import {attentionRegistrations} from '../modules/agentAttention/operations.js';
import {informationCenterRegistrations} from '../modules/informationCenter/operations.js';
import {informationLibraryRegistrations} from '../modules/informationCenter/library/operations.js';
import {informationRecommendationRegistrations} from '../modules/informationCenter/recommendation/operations.js';
import {informationAlertRegistrations} from '../modules/informationCenter/alerts/operations.js';
import {personalMemoryGrantRegistrations} from '../modules/personalMemoryGrants/operations.js';
import {pluginDataAccessRegistrations} from '../modules/plugins/dataGrantOperations.js';
import {pluginProjectBindingRegistrations} from '../modules/plugins/projectBindingOperations.js';
import {fileRegistrations} from '../modules/files/operations.js';
import {lockSourceRetrievalRelease} from '../modules/sources/retrievalReleaseLocks.js';
import {fetchLargePdf} from '../modules/sources/linkDownload.js';
import {importableArtifacts} from '../modules/artifacts/fileImport.js';
import {agentFileTurns} from '../modules/agents/fileTurns.js';
import {captureFilingRegistration} from '../modules/captureFiling/operations.js';
import {personalRetrievalRegistrations,egressNotificationRegistration} from '../modules/crossSpaceRetrieval/operations.js';
import {learningRegistrations} from '../modules/learning/operations.js';
import { calendarRegistrations } from "../modules/calendar/operations.js";
import {focusAreaRegistrations} from '../modules/focusAreas/operations.js';
import {graphViewStateRegistration} from '../modules/graph/operations.js';
import {dailyReportRunRegistration} from '../modules/dailyReports/runOperation.js';
import {captureRelocationRegistration} from '../modules/capture/relocationOperation.js';
import {activitySummaryRegistration} from '../modules/activity/summaryOperation.js';
import {activityUploadRegistration} from '../modules/activity/uploadOperation.js';
import {activityCreateRegistration} from '../modules/activity/createOperation.js';
import {captureCreateRegistration} from '../modules/capture/createOperation.js';
import {dailyCaptureSettingsRegistrations} from '../modules/dailyReports/operations.js';
import {activityStatusRegistrations} from '../modules/activity/operations.js';
import {briefingHighlightRegistrations} from '../modules/informationDigest/briefing/highlightOperations.js';
import {digestBackfillRegistrations} from '../modules/informationDigest/backfillOperations.js';
import {personalBriefingRequestRegistration} from '../modules/informationDigest/briefing/requestOperation.js';
import {briefingCancelRegistrations,projectBriefingRequestRegistration} from '../modules/informationDigest/briefing/operations.js';
import { briefingSettingsRegistrations } from '../modules/informationDigest/briefing/settingsOperations.js';
import { serendipityFeedbackRegistration } from '../modules/informationDigest/feedbackOperations.js';
import { interestRegistrations } from '../modules/interestProfile/operations.js';
import {compositionRetryRegistration} from '../modules/informationDigest/composition/operations.js';
import {annotationRetryRegistration} from '../modules/sourceAnnotation/operations.js';
import {deepReadingCancelRegistration,deepReadingStartRegistration} from '../modules/sources/deepReading/operations.js';
import { readingPreferenceRegistration, readingItemRegistrations } from '../modules/informationDigest/readingOperations.js';
import {bundleDecisionRegistrations} from '../modules/evolution/bundleOperations.js';
import {proposalApplyRegistrations,proposalRejectionRegistration,proposalConsentRegistration} from '../modules/proposals/operations.js';
import {automationFireRegistration} from '../modules/automations/fireRequests.js';
import {automationConfigurationRegistrations} from '../modules/automations/operations.js';
import {authorizationRequestRegistrations} from '../modules/policy/authorizationRequestOperations.js';
import {skillSourceRegistrations} from '../modules/skills/sourceRequests.js';
import {skillLocalRegistrations} from '../modules/skills/operations.js';
import {publicationRegistrations} from '../modules/publications/operations.js';
import {evolutionAssetOperationRegistrations} from '../modules/evolution/assetOperations.js';
import {promptOperationRegistrations} from '../modules/prompts/operations.js';
import {readingMethodOperationRegistrations} from '../modules/prompts/reading/operations.js';
import {runtimeContextPreviewRegistration} from '../modules/runtimeContext/previewRequests.js';
import {runtimeContextPolicyResolveRegistration} from '../modules/policy/runtimeContextOperations.js';
import {runtimeContextOperationRegistrations} from '../modules/runtimeContext/operations.js';
import {runtimeContextPolicyOperationRegistration} from '../modules/policy/runtimeContextOperations.js';
import {evolutionOperationRegistrations} from '../modules/evolution/operations.js';
import {spaceOperationRegistrations} from '../modules/spaces/operations.js';
import {contentAccessRegistrations} from '../modules/contentAccess/operations.js';
import {contentRetrievalRegistrations} from '../modules/retrieval/contentRequests.js';
import {academicRegistrations} from '../modules/academic/operations.js';
import {memoryHumanRegistrations} from '../modules/memory/humanOperations.js';
import {retrievalFeedbackReindexRegistrations} from '../modules/retrieval/feedbackReindexOperations.js';
import {objectSchemaRegistrations} from '../modules/knowledge/objectSchemaOperations.js';
import {knowledgeProposalRegistrations} from '../modules/knowledge/proposalOperations.js';
import {relationRegistrations} from '../modules/relations/operations.js';
import {readerRegistrations} from '../modules/reader/operations.js';
import {readerAgentRegistrations} from '../modules/reader/agentOperations.js';
import {readerQuestionRegistrations} from '../modules/reader/questionOperations.js';
import {researchExecutionRegistrations} from '../modules/projectResearch/executionOperations.js';
import {researchControlRegistrations} from '../modules/projectResearch/controlOperations.js';
import {researchAgentRegistrations} from '../modules/projectResearch/agentResearchOperations.js';
import {agentOperationRegistrations} from '../modules/agents/operations.js';
import {agentChatRegistrations} from '../modules/agents/chatOperations.js';
import {roomOperationRegistrations} from '../modules/rooms/operations.js';
import {agentGroupOperationRegistrations} from '../modules/agentGroups/operations.js';
import {runOperationRegistrations} from '../modules/runs/operations.js';
import {sessionOperationRegistrations} from '../modules/sessions/operations.js';
import {hostCommandRegistrations,hostDirectRegistrations} from '../modules/hosts/operations.js';
import {providerOperationRegistrations} from '../modules/providers/operations.js';
import {networkProfileOperationRegistrations} from '../modules/networkProfiles/operations.js';
import {acpAgentOperationRegistrations} from '../modules/acpAgents/operations.js';
import {pluginSettingsOperationRegistrations} from '../modules/plugins/settingsOperations.js';
import {systemSettingsOperationRegistrations} from '../modules/system/settingsOperations.js';
import {sourceCatalogOperationRegistrations} from '../modules/sources/sourceCatalogOperations.js';
import {deploymentOperationRegistrations} from '../modules/deployment/operations.js';
import {notificationOperationRegistrations} from '../modules/notifications/operations.js';
import {importedSessionRegistrations} from '../modules/importedSessions/operations.js';
import {researchAdhocRegistration} from '../modules/projectResearch/adhocOperation.js';
import {projectSourceProposalRegistrations} from '../modules/projects/sourceProposalOperations.js';
import {projectCorpusRegistrations} from '../modules/projects/corpusOperations.js';
import {inquiryAgentOperationRegistrations} from '../modules/inquiry/agentOperations.js';
import {projectFolderRegistrations} from '../modules/projectFolders/operations.js';
import {projectFolderIoRegistrations} from '../modules/projectFolders/ioOperations.js';
import {inquiryOperationRegistrations} from '../modules/inquiry/operations.js';
import {projectIngressRegistrations} from '../modules/projects/monitoring/operations.js';
import {projectIngressCommandRegistrations} from '../modules/projects/ingressOperations.js';
import {publicSummaryDraftRegistration} from '../modules/projects/publicSummaryDraftOperation.js';
import {projectWorkDocsRegistrations} from '../modules/projectWorkDocs/operations.js';
import {importedHistoryExtractionRegistration} from '../modules/importedSessions/extractionOperation.js';
import {projectSummaryBriefRegistration} from '../modules/projects/summaryBriefOperation.js';
import {projectManagementRegistrations} from '../modules/projects/managementOperations.js';
import {projectAgentRegistrations} from '../modules/projects/projectAgentOperations.js';
import {experimentRegistrations} from '../modules/experiments/operations.js';
import {researchWorkspaceRegistrations} from '../modules/projectResearch/workspaceOperations.js';
import {knowledgeExtractionRegistration} from '../modules/knowledgePromotion/extractionOperation.js';
import { developmentVerificationRegistrations } from "../modules/projectFolders/developmentVerification.js";
import {workspaceOperationRegistrations} from "../modules/projectFolders/workspaceOperations.js";
import {knowledgeReviewRegistrations} from '../modules/knowledgePromotion/reviewOperations.js';
import {knowledgeObjectRegistrations} from '../modules/knowledge/knowledgeObjectOperations.js';
import {noteObjectRegistrations} from '../modules/knowledge/noteObjectOperations.js';
import {sourceProcessingRegistrations} from '../modules/sources/sourceProcessingOperations.js';
import {sourceChannelCreateRegistration} from '../modules/sources/sourceChannelCreateOperation.js';
import {noteControlRegistrations} from '../modules/knowledge/noteControlOperations.js';
import {noteLinkRegistrations} from '../modules/knowledge/noteLinkOperations.js';
import {sourceObjectRegistrations} from '../modules/sources/sourceObjectOperations.js';
import {itemDeletionRegistrations} from '../modules/sources/itemDeletionOperations.js';
import {libraryLinkRegistrations} from '../modules/sources/libraryLinks/saveOperation.js';
import {materialProcessingRegistrations} from '../modules/sources/materialProcessing/operations.js';
import {sourcePostProcessingRegistrations} from '../modules/sources/postProcessing/operations.js';
import {sourceRetrievalRegistrations} from '../modules/sources/retrievalOperations.js';
import {sourceRecipeRegistrations} from '../modules/sources/sourceRecipeOperations.js';
import {customSourceRegistrations} from '../modules/sources/customSources/operations.js';
import {sourceGoalRegistrations} from '../modules/sources/goals/operations.js';
import {noteTrashPurgeRegistration} from '../modules/knowledge/noteTrashPurgeOperation.js';
import {sourceMonitorRegistrations} from '../modules/sources/sourceMonitorOperations.js';
import {gmailAgentReadSettingRegistration,gmailConnectionRegistrations,gmailDigestRegistrations,gmailMonitorRegistrations} from '../modules/sources/gmail/gmailOperations.js';
import {gmailAgentReadRegistration} from '../modules/sources/gmail/gmailAgentReadOperation.js';
import {gmailSummaryShareRegistration,gmailSummaryPreviewRegistration} from '../modules/sources/gmail/gmailSummaryShare.js';
import {gmailDigestReadRegistration} from '../modules/sources/gmail/gmailDigestReadOperation.js';
import {gmailDelegatedReadRegistration} from '../modules/sources/gmail/gmailDelegatedReadRegistration.js';
import {gmailDelegationRevokeRegistration} from '../modules/sources/gmail/gmailOperations.js';
import {gmailApplicationExecutionRegistrations} from '../modules/sources/gmail/gmailApplicationExecution.js';
import {gmailMonitorCardChoiceRegistrations} from '../modules/sources/gmail/gmailMonitorCardChoice.js';
import {monitoringStatusMineRegistration} from '../modules/monitoringStatus/monitoringStatusTool.js';
import {scheduleControlRegistrations,workCenterControlRegistration} from '../modules/monitoringStatus/scheduleControl.js';
import {scheduleRequestRegistrations} from '../modules/monitoringStatus/scheduleRequests.js';
import {gmailProjectApplicationUpdateRegistrations} from '../modules/sources/gmail/gmailProjectApplicationUpdates.js';
import {projectResourceRegistrations} from '../modules/projectResources/operations.js';
import {sourceRecipeCreateRegistration} from '../modules/sources/sourceRecipeCreateOperation.js';
import {sourceSubscriptionRegistrations} from '../modules/sources/sourceSubscriptionOperations.js';
import {projectSourceRegistrations} from '../modules/projects/projectSourceOperations.js';
import {threadCreationRegistrations} from '../modules/inquiry/threadCreationOperations.js';
import {taskLifecycleRegistrations} from '../modules/projectWork/taskLifecycleOperations.js';
import {taskSpacePlacementRegistration} from '../modules/projectWork/taskSpacePlacementOperation.js';
import {taskOperationRegistrations} from '../modules/tasks/operations.js';
import {planOperationRegistrations} from '../modules/plans/operations.js';
import {jobOperationRegistrations} from '../modules/jobs/operations.js';
import {sourceBackfillRegistrations} from '../modules/sources/sourceBackfillOperations.js';
import { boardOperationRegistrations } from '../modules/projectWork/boardOperations.js';
import { stopResearchProjectOperation } from '../modules/projectResearch/researchOperationCancel.js';
import { projectOperationRegistrations } from '../modules/projects/projectOperationOperations.js';
import { collaborationParticipantsRegistration } from '../modules/agentGroups/collaborationParticipantsOperation.js';
import { collaborationReadRegistration } from '../modules/agentGroups/collaborationReadOperation.js';
import { actionGrantRegistrations } from '../modules/policy/actionGrantOperations.js';
import { pluginOperations } from "../modules/plugins/registry.js";
import { researchCancelRegistration } from '../modules/projectResearch/researchCancelOperation.js';
import type { ServerConfig } from '../config.js';
import { dbPool } from '../modules/routeUtils/common.js';
import { loadSystemActionRegistry } from '../modules/systemActions/registry.js';
import { OperationExecutor } from '../modules/systemActions/operations/executor.js';
import type { OperationContribution } from '../modules/systemActions/operations/registrations.js';
import type { SystemActionId } from '@rainver/protocol';
import { catalogRegistration } from '../modules/systemActions/operations/catalog.js';

// What was already organised from a mailbox opens in the Project its owner allows it for.
setProjectResultRelease(releaseOnAuthorization);

/**
 * The server assembly owns the domain contributions. Their policies stay with each registration.
 *
 * A contribution's registrations are built when one of its operations is first used, so its ids are written out
 * here: a duplicate is refused at once, a list that is not what `register` gives when it is built.
 */
export async function assembleOperationExecutor(config: ServerConfig): Promise<OperationExecutor> {
  if (config.databaseUrl) composeServerDatabaseReadAuthority(config.databaseUrl);
  const pool = dbPool(config);
  const plugins = pluginOperations(config);
  const core = await loadSystemActionRegistry();
  const definitions = new Map([...core, ...plugins.map(item => [item.definition.id, item.definition] as const)]);
  const contributions: readonly OperationContribution<SystemActionId>[] = [
    { ids: ["auth.user.disable", "auth.user.enable"], register: () => accountOperationRegistrations(definitions,config,endProjectDataConsents) },
    { ids: ["host.workspace.create", "host.workspace.remove"], register: () => daemonWorkspaceRegistrations(definitions,config) },
    { ids: ["context_ops.review_cycle.run", "context_ops.observations.scan"], register: () => contextOpsRegistrations(definitions) },
    { ids: ["research.strategy.evaluate", "research.strategy.retry"], register: () => researchEvaluationRegistrations(config,definitions) },
    { ids: ["research.strategy.activate", "research.strategy.materialize"], register: () => researchStrategyRegistrations(config,definitions) },
    { ids: [
      "personal.retrieval.search", "personal.retrieval.resolve", "personal.retrieval.summary.store", "personal.retrieval.egress.disclose",
      "personal.retrieval.fused.store",
    ], register: () => personalRetrievalRegistrations(definitions) },
    { ids: ["attention.views.record", "attention.read_state.change"], register: () => attentionRegistrations(definitions) },
    { ids: [
      "information.topic_relation.create", "information.topic_relation.revoke", "information.supply.create", "information.supply.revoke",
    ], register: () => informationCenterRegistrations(definitions) },
    { ids: [
      "information.library.keep", "information.library.remove", "information.library.block", "information.library.unblock",
      "information.library.backfill",
    ], register: () => informationLibraryRegistrations(definitions) },
    { ids: [
      "information.recommendation.feedback", "information.recommendation.shown", "information.recommendation.preference.set",
      "information.recommendation.reset",
    ], register: () => informationRecommendationRegistrations(definitions) },
    { ids: [
      "information.alert.rule.create", "information.alert.rule.update", "information.alert.rule.cancel", "information.alert.settings.set",
    ], register: () => informationAlertRegistrations(definitions) },
    { ids: ["notes.organizer.change"], register: () => [noteOrganizerRegistration(definitions)] },
    { ids: [
      "personal_memory_grant.preview", "personal_memory_grant.create", "personal_memory_grant.revoke",
    ], register: () => personalMemoryGrantRegistrations(definitions) },
    { ids: [
      "plugin_data_grant.create", "plugin_data_grant.revoke", "plugin_data_grant.revoke_run", "plugin_data_grant.list", "agent_data_read.list",
    ], register: () => pluginDataAccessRegistrations(definitions,config) },
    { ids: [
      "official_plugin.project_binding.list", "official_plugin.project_binding.bind", "official_plugin.project_binding.unbind",
    ], register: () => pluginProjectBindingRegistrations(definitions,config) },
    { ids: ["capture.file"], register: () => [captureFilingRegistration(definitions)] },
    { ids: [
      "file.upload.begin", "file.upload.commit", "file.upload.cancel", "file.upload.matches", "file.import", "file.list", "file.get", "file.add",
      "file.share.propose", "file.copy_to_space", "file.use.remove", "file.restore", "file.purge", "file.storage.usage", "file.storage.accounts",
      "file.storage.quota.set",
    ], register: () => fileRegistrations(definitions,config,lockSourceRetrievalRelease,{fetchLink:fetchLargePdf(),artifacts:importableArtifacts},agentFileTurns) },
    { ids: ["space.egress_notifications.update"], register: () => [egressNotificationRegistration(definitions)] },
    { ids: ["learning.objective.create", "learning.item.create", "learning.item.review"], register: () => learningRegistrations(definitions) },
    { ids: ["focus_area.create", "focus_area.update", "focus_area.object.set"], register: () => focusAreaRegistrations(definitions) },
    { ids: ["calendar.event.create", "calendar.event.update", "calendar.event.delete"], register: () => calendarRegistrations(definitions) },
    { ids: ["graph.view_state.save"], register: () => [graphViewStateRegistration(definitions)] },
    { ids: ["daily_capture.run"], register: () => [dailyReportRunRegistration(definitions)] },
    { ids: ["daily_capture.settings.patch", "daily_capture.settings.set"], register: () => dailyCaptureSettingsRegistrations(definitions) },
    { ids: ["capture.relocate"], register: () => [captureRelocationRegistration(definitions)] },
    { ids: ["activity.summary.request"], register: () => [activitySummaryRegistration(definitions)] },
    { ids: ["activity.create"], register: () => [activityCreateRegistration(definitions)] },
    { ids: ["activity.upload"], register: () => [activityUploadRegistration(definitions)] },
    { ids: ["capture.create"], register: () => [captureCreateRegistration(definitions)] },
    { ids: ["activity.review", "activity.archive", "activity.consolidate"], register: () => activityStatusRegistrations(definitions) },
    { ids: [
      "briefing.personal.follow_up", "briefing.project.follow_up", "briefing.personal.adoption.preview", "briefing.project.adoption.preview",
      "briefing.personal.adoption.confirm", "briefing.project.adoption.confirm",
    ], register: () => briefingHighlightRegistrations(definitions) },
    { ids: ["digest.personal.backfill", "digest.project.backfill"], register: () => digestBackfillRegistrations(definitions) },
    { ids: ["briefing.personal.request"], register: () => [personalBriefingRequestRegistration(config,definitions)] },
    { ids: ["briefing.project.request"], register: () => [projectBriefingRequestRegistration(definitions)] },
    { ids: ["briefing.personal.cancel", "briefing.project.cancel"], register: () => briefingCancelRegistrations(config,definitions) },
    { ids: ["briefing.personal.settings.set", "briefing.project.settings.set"], register: () => briefingSettingsRegistrations(definitions) },
    { ids: ["digest.serendipity.feedback"], register: () => [serendipityFeedbackRegistration(definitions)] },
    { ids: [
      "interest.starter_pack.apply", "interest.history.backfill", "interest.candidate.accept", "interest.candidate.dismiss",
      "interest.settings.update", "interest.topic.create", "interest.topic.update", "interest.topic.archive",
    ], register: () => interestRegistrations(config,definitions) },
    { ids: ["reading.composition.retry"], register: () => [compositionRetryRegistration(definitions)] },
    { ids: ["reading.annotation.retry"], register: () => [annotationRetryRegistration(config,definitions)] },
    { ids: ["reading.deep_read.cancel"], register: () => [deepReadingCancelRegistration(config,definitions)] },
    { ids: ["reading.deep_read.start"], register: () => [deepReadingStartRegistration(config,definitions)] },
    { ids: ["reading.preference.set"], register: () => [readingPreferenceRegistration(definitions)] },
    { ids: ["reading.favorite.set", "reading.project_state.set", "reading.personal_state.set"], register: () => readingItemRegistrations(definitions) },
    { ids: [
      "evolution.bundle.decide", "evolution.bundle.approve", "evolution.bundle.reject", "evolution.bundle.rollback",
    ], register: () => bundleDecisionRegistrations(config,definitions) },
    { ids: ["proposal.accept", "proposal.rollback"], register: () => proposalApplyRegistrations(config,definitions) },
    { ids: ["proposal.reject"], register: () => [proposalRejectionRegistration(config,definitions)] },
    { ids: ["proposal.egress.approve"], register: () => [proposalConsentRegistration(config,definitions)] },
    { ids: [
      "workspace.change.get", "workspace.change.list", "workspace.branch.align", "workspace.retention.update",
      "workspace.integration.verification.get", "workspace.integration.verification.configure", "workspace.change.complete",
      "workspace.integration.retry", "workspace.change.abandon",
    ], register: () => workspaceOperationRegistrations(definitions,config) },
    { ids: ["workspace.development_verification.request", "workspace.development_verification.get"], register: () => developmentVerificationRegistrations(definitions) },
    { ids: ["room.collaboration.update_participants"], register: () => [collaborationParticipantsRegistration(definitions)] },
    { ids: ["room.collaboration.get"], register: () => [collaborationReadRegistration(definitions)] },
    { ids: ["system.actions.list"], register: () => [catalogRegistration(config,definitions)] },
    { ids: ["note.raise_as_question", "inquiry.thread.create"], register: () => threadCreationRegistrations(definitions) },
    { ids: ["knowledge.note.rollback", "knowledge.note.delete"], register: () => noteControlRegistrations(definitions) },
    { ids: ["knowledge.note.link.create", "knowledge.note.link.delete", "knowledge.note.jot"], register: () => noteLinkRegistrations(definitions) },
    { ids: [
      "source.item.save_url", "source.item.update", "source.item.queue", "source.item.triage", "source.evidence.create", "source.evidence.update",
      "source.evidence.link",
    ], register: () => sourceObjectRegistrations(config,definitions) },
    { ids: ["source.item.remove", "source.item.restore"], register: () => itemDeletionRegistrations(definitions) },
    { ids: ["library.link.save"], register: () => libraryLinkRegistrations(config,definitions) },
    { ids: [
      "source.material.start", "source.material.cancel", "source.material.request_storage", "source.material.show_markdown",
    ], register: () => materialProcessingRegistrations(config,definitions) },
    { ids: [
      "source.processing.decision.queue", "source.processing.decision.review", "source.processing.run_once",
    ], register: () => sourcePostProcessingRegistrations(config,definitions) },
    { ids: [
      "source.retrieval.search.request", "source.retrieval.brief.request", "source.query.preview", "source.retrieval.reindex",
    ], register: () => sourceRetrievalRegistrations(config,definitions) },
    { ids: ["source.recipe.plan.request", "source.recipe.dry_run.request", "source.recipe.activate"], register: () => sourceRecipeRegistrations(config,definitions) },
    { ids: [
      "source.custom.draft.create", "source.custom.handler.generate", "source.custom.handler.test.request", "source.custom.handler.activate",
      "source.custom.repair.request", "source.custom.rollback", "source.custom.pipeline_bridge", "source.custom.credential.create",
      "source.custom.settings.space.update", "source.custom.settings.instance.update",
    ], register: () => customSourceRegistrations(config,definitions) },
    { ids: [
      "source.goal.setup.begin", "source.goal.setup.message", "source.goal.create", "source.goal.edit", "source.goal.explore",
      "source.goal.preview.request", "source.goal.save", "source.goal.follow", "source.goal.feedback", "source.goal.check", "source.goal.resume",
      "source.goal.pause", "source.goal.delete", "source.goal.binding.rollback", "source.goal.binding.confirm_source", "source.goal.repair.publish",
      "source.goal.source_preference.set", "source.goal.source_preference.undo", "source.goal.theme.configure", "source.goal.theme.retry",
      "source.goal.theme.cancel",
    ], register: () => sourceGoalRegistrations(config,definitions) },
    { ids: ["knowledge.note.trash.purge"], register: () => [noteTrashPurgeRegistration(definitions)] },
    { ids: [
      "knowledge.note.create", "knowledge.note.update", "knowledge.collection.create", "knowledge.collection.update", "knowledge.collection.delete",
      "knowledge.collection.ensure_project", "knowledge.note.placement.add", "knowledge.note.placement.remove", "knowledge.note.share.revoke",
      "knowledge.note.tree.reorder",
    ], register: () => noteObjectRegistrations(definitions, config) },
    { ids: [
      "knowledge.source.create", "knowledge.source.update", "knowledge.source.archive", "note.promote_to_knowledge",
    ], register: () => knowledgeObjectRegistrations(definitions) },
    { ids: [
      "knowledge.item.propose_create", "knowledge.item.propose_update", "knowledge.item.propose_archive", "knowledge.claim.propose_create",
      "knowledge.claim.propose_update", "knowledge.claim.propose_archive", "knowledge.relation.propose_create", "knowledge.relation.propose_archive",
    ], register: () => knowledgeProposalRegistrations(definitions) },
    { ids: [
      "knowledge.object_kind.propose_create", "knowledge.object_kind.propose_update", "knowledge.object_kind.propose_deprecate",
      "knowledge.object_kind.propose_archive", "knowledge.object_schema.propose_import",
    ], register: () => objectSchemaRegistrations(definitions) },
    { ids: [
      "knowledge.retrieval.feedback", "knowledge.retrieval.reindex", "memory.retrieval.feedback", "memory.retrieval.reindex",
    ], register: () => retrievalFeedbackReindexRegistrations(definitions) },
    { ids: [
      "memory.propose_create", "memory.propose_update", "memory.archive", "memory.restore", "memory.revert", "memory.proposal.revise",
    ], register: () => memoryHumanRegistrations(definitions,config) },
    { ids: [
      "relation.person.create", "relation.person.update", "relation.person.archive", "relation.organization.create", "relation.identity.create",
      "relation.identity.delete", "relation.affiliation.propose", "relation.affiliation.end.propose", "relation.note.create",
      "relation.source_link.create",
    ], register: () => relationRegistrations(definitions) },
    { ids: ["publication.create", "publication.import", "publication.revoke"], register: () => publicationRegistrations(definitions) },
    { ids: ["automation.create", "automation.update", "automation.autonomy.configure"], register: () => automationConfigurationRegistrations(config,definitions) },
    { ids: ["automation.fire"], register: () => [automationFireRegistration(config,definitions)] },
    { ids: ["skill.binding.propose", "skill.review.propose", "skill.overlay.upsert"], register: () => skillLocalRegistrations(definitions,config) },
    { ids: ["policy.authorization_request.approve", "policy.authorization_request.reject"], register: () => authorizationRequestRegistrations(definitions,config) },
    { ids: ["skill.source.scan", "skill.source.preview", "skill.source.import"], register: () => skillSourceRegistrations(definitions,config) },
    { ids: [
      "evolution.target.create", "evolution.target.update", "evolution.signal.create", "evolution.signal.triage",
    ], register: () => evolutionOperationRegistrations(definitions) },
    { ids: [
      "runtime_context.work_context.create", "runtime_context.work_context.retrieval.set", "runtime_context.room_conversation.retrieval.set",
      "runtime_context.checkpoint.correct",
    ], register: () => runtimeContextOperationRegistrations(definitions) },
    { ids: ["runtime_context.policy.write"], register: () => [runtimeContextPolicyOperationRegistration(definitions)] },
    { ids: ["runtime_context.policy.resolve"], register: () => [runtimeContextPolicyResolveRegistration(definitions)] },
    { ids: ["runtime_context.preview.request"], register: () => [runtimeContextPreviewRegistration(definitions)] },
    { ids: [
      "evolution.asset.create", "evolution.asset.version.create", "evolution.asset.version.update", "evolution.asset.version.transition",
      "evolution.asset.pin.set", "evolution.asset.pin.archive", "evolution.asset.resolve", "evolution.asset.evaluation_case.create",
      "evolution.asset.evaluation_case.create_from_run", "evolution.asset.evaluation.record", "evolution.asset.evaluation.execute",
      "evolution.asset.promotion.propose", "evolution.workflow.preview", "evolution.workflow.save", "evolution.bundle.create", "evolution.target.run",
    ], register: () => evolutionAssetOperationRegistrations(definitions,assertReadingPromotion,readingGeneratedVersionReadable) },
    { ids: [
      "prompt.version.create", "prompt.deployment.set", "prompt.deployment.rollback", "prompt.evaluation.record", "prompt.promotion.propose",
      "prompt.render_preview", "prompt.resolve",
    ], register: () => promptOperationRegistrations(definitions,assertReadingPromotion,readingGeneratedVersionReadable) },
    { ids: [
      "reading_method.initialize", "reading_method.draft.save", "reading_method.sample.save", "reading_method.generation.start",
      "reading_method.generation.cancel", "reading_method.trial.start", "reading_method.trial.cancel", "reading_method.trial.judge",
      "reading_method.promotion.propose", "reading_method.rollback",
    ], register: () => readingMethodOperationRegistrations(definitions,config) },
    { ids: [
      "space.create", "space.invitation.create", "space.invitation.accept", "space.snapshot_defaults.update", "space.content_egress.update",
      "space.retrieval_settings.update",
    ], register: () => spaceOperationRegistrations(definitions,config) },
    { ids: ["content.access.update", "content.demotion.disclose", "content.publication.request"], register: () => contentAccessRegistrations(definitions) },
    { ids: [
      "reader.annotation.create", "reader.annotation.update", "reader.annotation.archive", "reader.annotation.range.replace", "reader.comment.create",
      "reader.comment.update", "reader.thread.update", "reader.evidence.create", "reader.memory.propose", "reader.knowledge.propose",
      "reader.position.write", "reader.file_position.write", "reader.appearance.set", "reader.document_note.create", "reader.annotation.note.add",
      "reader.note_excerpt.share", "reader.note_excerpt.convert",
    ], register: () => readerRegistrations(definitions,config) },
    { ids: [
      "reader.annotation.list", "reader.annotation.add", "reader.annotation.comment", "reader.annotation.note", "reader.note.read",
      "reader.note.organise",
    ], register: () => readerAgentRegistrations(definitions,config,agentFileTurns) },
    { ids: ["reader.question.ask", "reader.question.forget", "reader.answer.save"], register: () => readerQuestionRegistrations(definitions,config) },
    { ids: [
      "academic.paper.create", "academic.paper.update", "academic.paper.author.propose", "academic.paper.citation.propose",
    ], register: () => academicRegistrations(definitions) },
    { ids: [
      "knowledge.maintenance.scan", "knowledge.eval.report", "knowledge.eval.calibration.record", "knowledge.eval.diagnostics.report",
      "knowledge.claim.candidate_packet.create", "knowledge.claim.contradictions.scan", "knowledge.relation.discovery.scan",
      "knowledge.object_schema.suggestions.scan", "memory.maintenance.scan", "memory.maintenance.job.create", "memory.maintenance.job.run",
      "memory.consolidation.run", "ask_space.think", "knowledge.retrieval.search.request", "knowledge.retrieval.brief.request",
      "knowledge.retrieval.explain.request", "knowledge.create_safety.request", "memory.search.request", "memory.retrieval.search.request",
      "memory.retrieval.brief.request", "memory.create_safety.request",
    ], register: () => contentRetrievalRegistrations(definitions) },
    { ids: [
      "knowledge.evidence.add", "knowledge.evidence.remove", "knowledge.candidate.from_note", "knowledge.candidate.from_thread",
      "knowledge.candidate.from_interpretation", "knowledge.candidate.decide", "knowledge.candidate.reopen", "knowledge.candidate.packet.open",
      "knowledge.candidate.packet.close",
    ], register: () => knowledgeReviewRegistrations(definitions) },
    { ids: ["knowledge.candidate.extract"], register: () => [knowledgeExtractionRegistration(definitions)] },
    { ids: [
      "research.question.assessment.confirm", "research.intake.draft", "research.workflow.stage.record", "research.intake.limit",
      "research.standing.dismiss", "research.standing.retry", "research.area.initialize", "research.evidence_card.update",
      "research.checklist.create", "research.checklist.update", "research.checklist.delete", "research.claim.link", "research.claim.update",
      "research.screening.configure",
    ], register: () => researchWorkspaceRegistrations(definitions,config) },
    { ids: ["research.report.snapshot"], register: () => researchExecutionRegistrations(definitions,config) },
    { ids: [
      "research.intake.start", "research.workflow.trigger", "research.workflow.history_backfill", "research.question.resolve",
      "research.checkpoint.decide", "research.operation.retry", "research.operation.reconcile", "research.operation.item_limit",
      "research.operation.rescan", "research.result.adopt", "research.acquisition.start", "research.standing.action", "research.report.integrity",
      "research.question.refine", "project.corpus.backfill_sources",
    ], register: () => researchControlRegistrations(definitions,config) },
    { ids: ["research.start_acquisition", "research.adopt_result"], register: () => researchAgentRegistrations(definitions) },
    { ids: [
      "agent.create", "agent.role.instantiate", "agent.update", "agent.config.update", "agent.version.restore", "agent.runtime_default.set",
      "agent.assistant_settings.update", "agent.runtime_profile.create", "agent.runtime_profile.update", "agent.runtime_profile.ensure_host",
      "conversation.session_config.save", "agent.run.create", "agent.chat.reset_context",
    ], register: () => agentOperationRegistrations(definitions,config) },
    { ids: ["agent.chat.send", "agent.chat.retry"], register: () => agentChatRegistrations(definitions,config) },
    { ids: [
      "room.defaults.save", "room.settings.read", "room.create", "room.agent.add", "room.agent.add_preset", "room.agent.remove",
      "room.agent.reset_context", "room.agent.summarize_context", "room.agent.restart_from_summary", "room.invitation.create",
      "room.invitation.decide", "room.member.remove", "room.owner.transfer", "room.owner.claim", "room.conversation.archive",
      "room.conversation.restore", "room.conversation.restore_deleted", "room.conversation.delete", "room.conversation.delete_empty",
      "room.conversation.create", "room.conversation.attach_references", "room.message.send", "room.message.withdraw_queued", "room.message.retry",
      "room.message.continue_after_proposal", "room.quota.continue", "room.discussion.start", "room.discussion.stop", "room.discussion.extend",
    ], register: () => roomOperationRegistrations(definitions,config) },
    { ids: [
      "agent_group.create", "agent_group.update", "agent_group.message.send", "agent_group.status.set",
    ], register: () => agentGroupOperationRegistrations(definitions,config) },
    { ids: [
      "run.stop", "run.abandon", "run.resume", "run.execute", "run.finalize", "run.quota_recovery.update", "run.live_input.submit",
    ], register: () => runOperationRegistrations(definitions,config) },
    { ids: [
      "assistant.thread.link", "assistant.transfer.preview", "assistant.transfer.send", "assistant.thread.create", "session.create", "session.delete",
      "session.message.add", "session.reflect", "conversation.execution.initialize", "conversation.execution.attachment.mutate",
      "conversation.execution.preflight",
    ], register: () => sessionOperationRegistrations(definitions,config) },
    { ids: [
      "host.workspace.register", "host.runtime.install", "host.runtime.uninstall", "host.runtime.own_update", "host.runtime.managed_update",
      "host.runtime.rollback", "host.runtime.usage.refresh", "host.runtime.account.add", "host.runtime.account.update", "host.runtime.account.remove",
      "host.ordinary_tool.install", "host.ordinary_tool.register", "host.ordinary_tool.remove", "host.ordinary_tool.account.logout",
      "agent.host_state.reset", "host.location.ambient.sync",
    ], register: () => hostCommandRegistrations(definitions,config) },
    { ids: ["host.runtime.provisioning.retry", "host.provider_proxy.set", "host.revoke"], register: () => hostDirectRegistrations(definitions,config) },
    { ids: [
      "provider.create", "provider.create_from_preset", "provider.update", "provider.delete", "provider.credential.add", "provider.credential.remove",
      "provider.pool_config.update", "provider.grant.set", "provider.grant.revoke", "provider.task_policy.set", "provider.task_policy.delete",
      "provider.subscription_quota_policy.set", "provider.subscription.disconnect", "provider.test", "provider.plan_usage.refresh",
      "provider.subscription.quota.refresh", "provider.plan_usage.link.set", "provider.plan_usage.link.delete",
    ], register: () => providerOperationRegistrations(definitions,config) },
    { ids: ["network_profile.create", "network_profile.update", "network_profile.delete"], register: () => networkProfileOperationRegistrations(definitions,config) },
    { ids: ["acp_agent.enable", "acp_agent.disable"], register: () => acpAgentOperationRegistrations(definitions,config) },
    { ids: [
      "official_plugin.enable", "official_plugin.disable", "official_plugin.settings.update",
    ], register: () => pluginSettingsOperationRegistrations(definitions,config) },
    { ids: ["system.instance_settings.update", "system.backup.create"], register: () => systemSettingsOperationRegistrations(definitions,config) },
    { ids: [
      "source_catalog.provider.update", "source_catalog.connector.update", "source_catalog.mapping.update",
    ], register: () => sourceCatalogOperationRegistrations(definitions,config) },
    { ids: ["deployment.job.create", "deployment.job.cancel"], register: () => deploymentOperationRegistrations(definitions,config) },
    { ids: ["notification.webhook.dispatch"], register: () => notificationOperationRegistrations(definitions,config) },
    { ids: [
      "host.location.ambient.policy.set", "host.location.ambient.reminder.set", "imported_session.visibility.set", "imported_session.delete",
    ], register: () => importedSessionRegistrations(definitions,config) },
    { ids: ["research.ask_ai"], register: () => [researchAdhocRegistration(definitions,config)] },
    { ids: ["project.source.propose_backfill"], register: () => projectSourceProposalRegistrations(definitions,config) },
    { ids: ["project.corpus.upsert", "project.corpus.update"], register: () => projectCorpusRegistrations(definitions) },
    { ids: [
      "project.folder.draft.upsert", "project.folder.draft.discard", "project.folder.draft.close_save", "project.folder.unregister",
      "project.folder.update", "project.folder.archive", "project.folder.location.activate", "project.folder.execution_config.create",
      "project.folder.execution_config.update",
    ], register: () => projectFolderRegistrations(definitions,config) },
    { ids: [
      "project.folder.create", "project.folder.scan", "project.folder.draft.save", "project.folder.revision.restore",
    ], register: () => projectFolderIoRegistrations(definitions,config) },
    { ids: [
      "inquiry.relation.add", "inquiry.relation.remove", "inquiry.thread.set_primary_parent", "inquiry.note.link", "inquiry.note.unlink",
      "inquiry.personal_focus.set", "inquiry.shared_focus.configure", "inquiry.definition.revise", "inquiry.iteration.record", "inquiry.work.update",
      "inquiry.lifecycle.transition", "inquiry.problem.record_work", "inquiry.problem.close_round", "inquiry.task.link",
      "inquiry.task.reference_result", "inquiry.signal.create", "inquiry.candidate.decide", "inquiry.candidate.reopen", "inquiry.review_packet.open",
      "inquiry.review_packet.close", "inquiry.delta_brief.generate",
    ], register: () => inquiryOperationRegistrations(definitions) },
    { ids: [
      "inquiry.record_work", "inquiry.close_round", "inquiry.record_conclusion", "inquiry.link_task", "inquiry.reference_task_result",
    ], register: () => inquiryAgentOperationRegistrations(definitions) },
    { ids: ["project.monitoring.details.update", "project.monitoring.state.update"], register: () => projectIngressRegistrations(definitions,config) },
    { ids: [
      "project.monitoring.source.setup", "project.monitoring.proposal.create", "project.monitoring.reconcile", "project.monitoring.run.start",
      "project.monitoring.feedback", "project.source.bind.propose", "project.source.setup.propose", "project.summary.feedback",
    ], register: () => projectIngressCommandRegistrations(definitions,config) },
    { ids: ["project.public_summary.draft.generate"], register: () => [publicSummaryDraftRegistration(definitions,config)] },
    { ids: [
      "project.work_docs.settings.update", "project.work_docs.structure.ensure", "project.work_docs.consolidate",
      "project.work_docs.backfill.request", "project.work_docs.backfill.cancel", "project.work_docs.backfill.resume", "project.work_docs.entry.share",
      "project.work_docs.entry.resolve", "project.work_docs.document.deprecate",
      "project.work_docs.document.release", "project.work_docs.confidential.lift",
    ], register: () => projectWorkDocsRegistrations(definitions) },
    { ids: ["project.imported_sessions.extract"], register: () => [importedHistoryExtractionRegistration(definitions,config)] },
    { ids: ["project.summary.brief.request"], register: () => [projectSummaryBriefRegistration(definitions)] },
    { ids: [
      "project.public_summary.save", "project.public_summary.publish", "project.public_summary.revoke", "project.update", "project.archive",
      "project.notebook.chat", "project.focus_area.set", "project.review_session.open", "project.update.report", "project.update.undo",
      "project.create", "project.member.add", "project.member.remove", "project.brief.create", "project.brief.submit_review", "project.brief.publish",
      "project.instruction.create", "project.instruction.submit_review", "project.instruction.publish", "project.attention.set_state",
      "decision.case.create", "decision.option.add", "decision.criterion.add", "decision.option.score", "decision.case.decide",
      "decision.commitment.add", "decision.commitment.deliver",
    ], register: () => projectManagementRegistrations(definitions,config,endProjectDataConsents) },
    { ids: ["project.agent.add", "project.agent.remove", "project.agent.default_model.save"], register: () => projectAgentRegistrations(definitions) },
    { ids: [
      "experiment.definition.create", "experiment.definition.update", "experiment.version.create", "experiment.version.approve",
      "experiment.run.create", "experiment.run.launch", "experiment.run.complete", "experiment.observation.record",
      "experiment.interpretation.create", "experiment.interpretation.review", "experiment.interpretation.convert",
    ], register: () => experimentRegistrations(definitions) },
    { ids: ["research.cancel_acquisition"], register: () => [researchCancelRegistration(definitions)] },
    { ids: ["policy.action_grant.create", "policy.action_grant.revoke"], register: () => actionGrantRegistrations(config,definitions) },
    { ids: ["project.operation.create", "project.operation.cancel"], register: () => projectOperationRegistrations(definitions, stopResearchProjectOperation) },
    { ids: [
      "project.source.bind", "project.source.update", "project.source.unbind", "project.source.backfill",
    ], register: () => projectSourceRegistrations(definitions) },
    { ids: ["board.configure", "task.move_to_column"], register: () => boardOperationRegistrations(config,definitions) },
    { ids: [
      "task.set_status", "task.delete", "task.report", "task.complete", "task.request_review", "task.handoff",
    ], register: () => taskLifecycleRegistrations(config,definitions) },
    { ids: ["task.place_in_space_board"], register: () => [taskSpacePlacementRegistration(config,definitions)] },
    { ids: [
      "task.create", "task.update", "task.evaluation.record", "task.plan.request", "task.run.create", "board.create", "board.update",
    ], register: () => taskOperationRegistrations(config,definitions) },
    { ids: ["plan.execute", "plan.reconcile"], register: () => planOperationRegistrations(config,definitions) },
    { ids: ["job.cancel"], register: () => jobOperationRegistrations(config,definitions,settleRunBehindJob) },
    { ids: [
      "source.backfill.preview", "source.backfill.create_plan", "source.backfill.pause", "source.backfill.resume", "source.backfill.start.propose",
    ], register: () => sourceBackfillRegistrations(definitions) },
    { ids: ["source.channel.set_subscription", "source.recommendation.decide"], register: () => sourceSubscriptionRegistrations(config,definitions) },
    { ids: ["source.channel.update", "source.channel.scan"], register: () => sourceMonitorRegistrations(config,definitions) },
    { ids: ["source.gmail.connection.disconnect", "source.gmail.connection.forget"], register: () => gmailConnectionRegistrations(definitions) },
    { ids: ["source.gmail.monitor.set_status", "source.gmail.monitor.delete"], register: () => gmailMonitorRegistrations(definitions) },
    { ids: ["source.gmail.digest.set_status", "source.gmail.digest.set_time", "source.gmail.digest.end"], register: () => gmailDigestRegistrations(definitions) },
    { ids: ["source.gmail.connection.set_agent_read"], register: () => [gmailAgentReadSettingRegistration(definitions,config)] },
    { ids: ["browser.page.use"], register: () => [browserPageRegistration(definitions)] },
    { ids: ["browser.page.interact"], register: () => [browserInteractionRegistration(definitions)] },
    { ids: ["source.gmail.mail.read"], register: () => [gmailAgentReadRegistration(definitions,config)] },
    { ids: ["source.gmail.digest.read"], register: () => [gmailDigestReadRegistration(definitions,config)] },
    { ids: ["source.gmail.delegated.read"], register: () => [gmailDelegatedReadRegistration(definitions,config)] },
    { ids: ["source.gmail.delegation.revoke"], register: () => [gmailDelegationRevokeRegistration(definitions)] },
    { ids: [
      "source.gmail.application_updates.execution_options", "source.gmail.application_updates.select_execution",
    ], register: () => gmailApplicationExecutionRegistrations(definitions) },
    { ids: ["source.gmail.monitor.mailbox_options", "source.gmail.monitor.select_mailbox"], register: () => gmailMonitorCardChoiceRegistrations(definitions) },
    { ids: ["monitoring.status.mine"], register: () => [monitoringStatusMineRegistration(config,definitions)] },
    { ids: [
      "schedule.preview", "schedule.update", "schedule.set_status", "schedule.run_now", "schedule.create_automation",
    ], register: () => scheduleControlRegistrations(config,definitions) },
    { ids: ["work.center.control"], register: () => [workCenterControlRegistration(config,definitions)] },
    { ids: [
      "schedule.request_own", "schedule.request_status", "schedule.request.options", "schedule.request.choose",
    ], register: () => scheduleRequestRegistrations(config,definitions) },
    { ids: [
      "source.gmail.application_updates.project_list", "source.gmail.application_updates.project_set_status",
      "source.gmail.application_updates.project_set_schedule", "source.gmail.application_updates.project_check_now",
    ], register: () => gmailProjectApplicationUpdateRegistrations(definitions,config) },
    { ids: [
      "project.resource_grant.list", "project.resource_grant.save", "project.resource_grant.revoke", "project.resource_grant.propose",
      "project.resource_grant.propose_revoke", "source.gmail.application_updates.project_create", "source.gmail.application_updates.project_change",
    ], register: () => projectResourceRegistrations(definitions,config) },
    { ids: ["source.gmail.summary.share"], register: () => [gmailSummaryShareRegistration(definitions)] },
    { ids: ["source.gmail.summary.preview"], register: () => [gmailSummaryPreviewRegistration(definitions)] },
    { ids: ["source.recipe.create"], register: () => [sourceRecipeCreateRegistration(config,definitions)] },
    { ids: ["source.channel.create"], register: () => [sourceChannelCreateRegistration(config,definitions)] },
    { ids: [
      "source.processing.rule.create", "source.processing.rule.update", "source.processing.rule.dispatch", "source.extraction.dispatch",
    ], register: () => sourceProcessingRegistrations(config,definitions) },
  ];
  return new OperationExecutor(pool, config, plugins, contributions);
}
