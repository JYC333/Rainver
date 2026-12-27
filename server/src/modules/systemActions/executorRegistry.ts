import { registerProposalDecisionExecutor } from "../proposals/proposalDecisionExecutor.js";
import type { SystemActionId } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import type { AgentRunRecord } from "../runs/repository.js";
import type { SystemActionExecutor } from "./gateway.js";
import { registerInquirySystemActionExecutors } from "../inquiry/inquirySystemActionExecutors.js";
import { registerMemoryDirectWriteExecutors } from "../memory/memoryDirectWriteExecutors.js";
import { registerKnowledgePromotionSystemActionExecutors } from "../knowledgePromotion/knowledgePromotionSystemActionExecutors.js";
import { registerProjectResearchSystemActionExecutors } from "../projectResearch/projectResearchSystemActionExecutors.js";
import { registerSourcesSystemActionExecutors } from "../sources/sourcesSystemActionExecutors.js";
import { registerProjectsSystemActionExecutors } from "../projects/projectsSystemActionExecutors.js";
import { registerPlansSystemActionExecutors } from "../plans/plansSystemActionExecutors.js";
import { registerProjectWorkSystemActionExecutors } from "../projectWork/projectWorkSystemActionExecutors.js";
import { registerPolicySystemActionExecutors } from "../policy/policySystemActionExecutors.js";
import { registerConversationInputResourceExecutors } from "../sessions/conversationInputResourceService.js";
import { registerConversationHistoryExecutors } from "../sessions/conversationHistorySystemActionExecutors.js";
import { registerAgentSubscriptionQuotaExecutor } from "../hosts/agentSubscriptionQuota.js";
import { registerPersonalAccountReadExecutor } from "../agents/personalAccountRead.js";
import { registerAgentHandoffExecutors } from "../agentGroups/sessionHandoff.js";
import { registerMonitoringStatusExecutors } from "../monitoringStatus/monitoringStatusTool.js";
import { registerLibraryLinkExecutors } from "../sources/libraryLinks/statusTool.js";
import { registerInformationCenterReadExecutor } from "../informationCenter/assistantRead.js";
import { registerInformationRelationExecutor } from "../informationCenter/assistantRelations.js";
import { registerInformationAlertExecutor } from "../informationCenter/alerts/assistant.js";
import { registerInformationFollowTool } from "../informationCenter/followProposal.js";
import { registerProjectWorkDocsSystemActionExecutors } from "../projectWorkDocs/agentTools.js";

/**
 * Central import of per-module `registerXxxSystemActionExecutors` functions,
 * the same shape as `proposals/applierRegistry.ts`. Owning modules register
 * their own System Action executors here. Do not hand-maintain them on
 * `SystemActionDispatcher`. Adding an executor is one call in this file.
 *
 * `granted` carries each family's own pre-check (mirroring what the
 * dispatcher already computed to decide whether it is worth resolving a
 * database pool at all) — the two families gate independently because a
 * Run can hold one without the other.
 */
export function registerModuleSystemActionExecutors(
  executors: Map<SystemActionId, SystemActionExecutor>,
  config: ServerConfig,
  run: AgentRunRecord,
  granted: { generic: boolean; researchAcquisition: boolean },
  context: { messageId: string | null } = { messageId: null },
): void {
  if (granted.generic && config.databaseUrl && run.instructed_by_user_id) {
    registerInquirySystemActionExecutors(executors, config, run);
    registerKnowledgePromotionSystemActionExecutors(executors, config, run);
    registerSourcesSystemActionExecutors(executors, config, run);
    registerProjectsSystemActionExecutors(executors, config, run);
    registerPlansSystemActionExecutors(executors, config, run);
    registerProjectWorkSystemActionExecutors(executors, config, run);
    registerPolicySystemActionExecutors(executors, config, run);
    registerProposalDecisionExecutor(executors, config, run);
    registerMonitoringStatusExecutors(executors, config, run);
    registerLibraryLinkExecutors(executors, config, run);
    registerInformationCenterReadExecutor(executors, config, run);
    registerInformationFollowTool(executors, config, run);
    registerInformationRelationExecutor(executors, config, run);
    registerInformationAlertExecutor(executors, config, run);
    registerProjectWorkDocsSystemActionExecutors(executors, config, run, context);
  }
  // Memory alone does not require an instructing person. An Agent's persona
  // write is the one memory write an unattended Run may make
  // ([ADR 0003](../../../../.agent/decisions/0003-memory-proposal-flow.md) §5),
  // and a family that is not registered at all cannot make it. Everything else
  // the family can do still needs one, refused inside the executors with a
  // reason rather than by being invisible.
  if (granted.generic && config.databaseUrl) {
    registerMemoryDirectWriteExecutors(executors, config, run);
    // Registers only for a Room handoff turn; every other Run is left without it.
    registerAgentHandoffExecutors(executors, config, run);
    // The conversation's recorded history, for any Run that belongs to one.
    registerConversationHistoryExecutors(executors, config, run);
    registerAgentSubscriptionQuotaExecutor(executors, config, run);
    registerPersonalAccountReadExecutor(executors, config, run);
    if (context.messageId) {
      registerConversationInputResourceExecutors(executors, config, run, context.messageId);
    }
  }
  if (granted.researchAcquisition && config.databaseUrl && run.instructed_by_user_id) {
    registerProjectResearchSystemActionExecutors(executors, config, run);
  }
}
