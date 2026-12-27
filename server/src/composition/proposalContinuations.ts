import { ConversationContinuationRegistry } from "../modules/proposals/continuationRegistry.js";
import { registerProjectDefinitionContinuation } from "../modules/projects/projectDefinitionProposalApplier.js";
import { registerAgentDelegationContinuation } from "../modules/agentGroups/delegationContinuation.js";
import { registerResearchAcquisitionContinuation } from "../modules/projectResearch/researchAcquisitionContinuation.js";
import { registerRoomDiscussionContinuations } from "../modules/rooms/discussionContinuations.js";

export function createDefaultConversationContinuationRegistry(): ConversationContinuationRegistry {
  const registry = new ConversationContinuationRegistry();
  registerProjectDefinitionContinuation(registry);
  registerAgentDelegationContinuation(registry);
  registerResearchAcquisitionContinuation(registry);
  registerRoomDiscussionContinuations(registry);
  return registry;
}
