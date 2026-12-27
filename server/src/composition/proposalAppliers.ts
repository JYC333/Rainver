import { assertReadingPromotion } from "../modules/prompts/reading/workspace.js";
import { lockReadingRunAuthority } from "./readingReadLocks.js";
import { registerMonitoringApplier } from "../modules/projects/monitoring/applier.js";
import { registerSkillProposalAppliers } from "../modules/skills/proposalApplier.js";
import { registerKnowledgeProposalAppliers } from "../modules/knowledge/proposalApplier.js";
import { registerTaskProposalAppliers } from "../modules/tasks/proposalApplier.js";
import { registerProjectFolderProposalAppliers } from "../modules/projectFolders/index.js";
import { registerRetrievalDiagnosticsProposalAppliers } from "../modules/retrieval/artifacts/diagnostics.js";
import { registerRetrievalMaintenanceProposalAppliers } from "../modules/retrieval/maintenance/artifacts.js";
import { registerMemoryMaintenanceProposalAppliers } from "../modules/memory/maintenanceArtifacts.js";
import { registerClaimCandidatePacketProposalAppliers } from "../modules/knowledge/claimCandidatePackets.js";
import { registerRelationDiscoveryProposalAppliers } from "../modules/knowledge/relationDiscoveryArtifacts.js";
import { registerCustomSourceProposalAppliers } from "../modules/sources/customSources/customSourceProposalApplier.js";
import { registerSourceRecipeProposalAppliers } from "../modules/sources/sourceRecipes/recipeProposalApplier.js";
import { registerSourceChannelProposalAppliers } from "../modules/sources/sourceChannelProposalApplier.js";
import { registerSourceBackfillProposalAppliers } from "../modules/sources/sourceBackfillProposalApplier.js";
import { registerGmailMonitorProposalApplier } from "../modules/sources/gmail/gmailMonitors.js";
import { registerFileShareApplier } from "../modules/files/index.js";
import { lockSourceRetrievalRelease } from "../modules/sources/retrievalReleaseLocks.js";
import { registerInformationFollowApplier } from "../modules/informationCenter/followProposal.js";
import { registerScheduleRequestProposalApplier } from "../modules/monitoringStatus/scheduleRequests.js";
import { registerProjectResourceProposalAppliers, type ProjectResourceRequestCommands } from "../modules/projectResources/requestAppliers.js";
import { registerGmailDigestProposalApplier } from "../modules/sources/gmail/gmailDigests.js";
import { registerGmailSetupProposalApplier } from "../modules/sources/gmail/gmailSetupProposal.js";
import { registerProjectMemberMailboxApproval } from "../modules/projects/memberMailboxApproval.js";
import { registerGmailDelegationProposalApplier } from "../modules/sources/gmail/gmailDelegations.js";
import { registerProjectSourceProposalAppliers } from "../modules/projects/projectSourceProposalApplier.js";
import { registerEvolvableAssetPromotionProposalApplier } from "../modules/evolution/assetPromotionProposalApplier.js";
import { registerWorkflowSaveProposalApplier } from "../modules/evolution/workflowSaveProposalApplier.js";
import { registerPlanProposalAppliers } from "../modules/plans/proposalApplier.js";
import { registerWorkflowExecutionProposalAppliers } from "../modules/automations/workflowExecutionProposalApplier.js";
import { registerEvolutionBundleProposalApplier } from "../modules/evolution/bundleProposalApplier.js";
import { registerResearchProposalAppliers } from "../modules/research/proposalApplier.js";
import { registerEgressReviewProposalApplier } from "../modules/proposals/egressReviewApplier.js";
import { registerProjectDefinitionProposalAppliers } from "../modules/projects/projectDefinitionProposalApplier.js";
import { registerImportedHistoryProposalAppliers } from "../modules/importedSessions/extractionApplier.js";
import { registerResearchHistoryExtendApplier } from "../modules/projectResearch/researchHistoryExtendApplier.js";
import { registerMemoryProposalAppliers } from "../modules/memory/proposalApplier.js";
import { ProposalApplierRegistry, type ProposalApplierContributor } from "../modules/proposals/applierRegistry.js";

export const projectResourceRequestCommands: ProjectResourceRequestCommands = {
  async continueSourceGoal(...args) {
    const { continueApprovedGoalSourceRequest } = await import("../modules/sources/goals/approvedSourceContinuation.js");
    return continueApprovedGoalSourceRequest(...args);
  },
  async sourceRules(db, config) {
    const { SourcePostProcessingService } = await import("../modules/sources/postProcessing/service.js");
    return new SourcePostProcessingService(db, config);
  },
  async monitoring(db, config) {
    const { ProjectMonitoringService } = await import("../modules/projects/monitoring/service.js");
    return new ProjectMonitoringService(db, config);
  },
};

export function createDefaultProposalApplierRegistry(
  contributor?: ProposalApplierContributor,
): ProposalApplierRegistry {
  const registry = new ProposalApplierRegistry();
  registerMemoryProposalAppliers(registry);
  registerSkillProposalAppliers(registry);
  registerKnowledgeProposalAppliers(registry);
  registerClaimCandidatePacketProposalAppliers(registry);
  registerRelationDiscoveryProposalAppliers(registry);
  registerRetrievalDiagnosticsProposalAppliers(registry);
  registerRetrievalMaintenanceProposalAppliers(registry);
  registerMemoryMaintenanceProposalAppliers(registry);
  registerImportedHistoryProposalAppliers(registry);
  registerTaskProposalAppliers(registry);
  registerProjectFolderProposalAppliers(registry);
  registerCustomSourceProposalAppliers(registry);
  registerSourceRecipeProposalAppliers(registry);
  registerSourceChannelProposalAppliers(registry);
  registerSourceBackfillProposalAppliers(registry);
  registerGmailMonitorProposalApplier(registry);
  registerInformationFollowApplier(registry);
  registerFileShareApplier(registry, lockSourceRetrievalRelease);
  registerScheduleRequestProposalApplier(registry);
  registerProjectResourceProposalAppliers(registry, projectResourceRequestCommands);
  registerGmailDigestProposalApplier(registry);
  registerGmailSetupProposalApplier(registry);
  registerGmailDelegationProposalApplier(registry);
  registerProjectMemberMailboxApproval(registry);
  registerProjectSourceProposalAppliers(registry);
  registerEvolvableAssetPromotionProposalApplier(registry, assertReadingPromotion, lockReadingRunAuthority);
  registerWorkflowSaveProposalApplier(registry);
  registerPlanProposalAppliers(registry);
  registerWorkflowExecutionProposalAppliers(registry);
  registerEvolutionBundleProposalApplier(registry);
  registerResearchProposalAppliers(registry);
  registerEgressReviewProposalApplier(registry);
  registerProjectDefinitionProposalAppliers(registry);
  registerMonitoringApplier(registry);
  registerResearchHistoryExtendApplier(registry);
  contributor?.applyProposalAppliers(registry);
  return registry;
}
