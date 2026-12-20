import type {z} from "zod";
import { registerMonitoringApplier } from "../projects/monitoring/applier.js";
import {
  memoryColumnsWithAccess,
  serializeMemoryRow,
  type MemoryRow,
} from "../memory/repository.js";
import type { ServerConfig } from "../../config.js";
import { registerSkillProposalAppliers } from "../skills/proposalApplier.js";
import { registerKnowledgeProposalAppliers } from "../knowledge/proposalApplier.js";
import { registerTaskProposalAppliers } from "../tasks/proposalApplier.js";
import { registerProjectFolderProposalAppliers } from "../projectFolders/index.js";
import { registerRetrievalDiagnosticsProposalAppliers } from "../retrieval/artifacts/diagnostics.js";
import { registerRetrievalMaintenanceProposalAppliers } from "../retrieval/maintenance/artifacts.js";
import { registerMemoryMaintenanceProposalAppliers } from "../memory/maintenanceArtifacts.js";
import { registerClaimCandidatePacketProposalAppliers } from "../knowledge/claimCandidatePackets.js";
import { registerRelationDiscoveryProposalAppliers } from "../knowledge/relationDiscoveryArtifacts.js";
import { registerCustomSourceProposalAppliers } from "../sources/customSources/customSourceProposalApplier.js";
import { registerSourceRecipeProposalAppliers } from "../sources/sourceRecipes/recipeProposalApplier.js";
import { registerSourceChannelProposalAppliers } from "../sources/sourceChannelProposalApplier.js";
import { registerSourceBackfillProposalAppliers } from "../sources/sourceBackfillProposalApplier.js";
import { registerGmailMonitorProposalApplier } from "../sources/gmail/gmailMonitors.js";
import { registerInformationFollowApplier } from "../informationCenter/followProposal.js";
import { registerScheduleRequestProposalApplier } from "../monitoringStatus/scheduleRequests.js";
import { registerProjectResourceProposalAppliers } from "../projectResources/requests.js";
import { registerGmailPrivateReadProposalApplier } from "../sources/gmail/gmailPrivateReadHandoff.js";
import { registerGmailDigestProposalApplier } from "../sources/gmail/gmailDigests.js";
import { registerGmailSetupProposalApplier } from "../sources/gmail/gmailSetupProposal.js";
import { registerProjectMemberMailboxApproval } from "../projects/memberMailboxApproval.js";
import { registerGmailDelegationProposalApplier } from "../sources/gmail/gmailDelegations.js";
import { registerGmailPrivateCheckProposalApplier } from "../sources/gmail/gmailPrivateCheck.js";
import { registerProjectSourceProposalAppliers } from "../projects/projectSourceProposalApplier.js";
import { registerEvolvableAssetPromotionProposalApplier } from "../evolution/assetPromotionProposalApplier.js";
import { registerWorkflowSaveProposalApplier } from "../evolution/workflowSaveProposalApplier.js";
import { registerPlanProposalAppliers } from "../plans/proposalApplier.js";
import { registerWorkflowExecutionProposalAppliers } from "../automations/workflowExecutionProposalApplier.js";
import { registerEvolutionBundleProposalApplier } from "../evolution/bundleProposalApplier.js";
import { registerResearchProposalAppliers } from "../research/proposalApplier.js";
import { registerEgressReviewProposalApplier } from "./egressReviewApplier.js";
import { registerProjectDefinitionProposalAppliers } from "../projects/projectDefinitionProposalApplier.js";
import { registerImportedHistoryProposalAppliers } from "../importedSessions/extractionApplier.js";
import { registerResearchHistoryExtendApplier } from "../projectResearch/researchHistoryExtendApplier.js";
import {
  PgMemoryApplyRepository,
  type ApplyProposal,
} from "../memory/memoryApplyRepository.js";
import type { Queryable } from "./repository.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { enqueueRetrievalEmbeddingBackfillWithQueue } from "../retrieval/embedding/job.js";
import type { OperationActor, ProposalAcceptResultType } from "@rainver/protocol";
import { validateProposalPayload } from "./payloadSchemas.js";
import type { WithAccessLevel } from "../access/contentAccessTypes.js";
export { ProposalPayloadValidationError } from "./payloadSchemas.js";

export interface ProposalApplyContext {
  config: ServerConfig;
  /** Pre-admitted Proposal/request closure, owned by the canonical apply transaction. */
  proposalTransitions?:Awaited<ReturnType<typeof import('../systemActions/operations/proposalTransitions.js').lockProposalTransitions>>;
  db: Queryable;
  proposal: ApplyProposal;
  /** The current approver, retained for policy, approved_by and review attribution. */
  userId: string;
  /** Host-verified original requester for a linked operation; never the reviewer. */
  requester?: OperationActor;
  /** The approver decided directly, on their own (`ProposalAcceptOptions.ownerCardDecision`). */
  ownerCardDecision?: boolean;
  /** The decision named the revision the approver was shown and it matched the locked row (`ProposalAcceptOptions.expectedRevision`). */
  revisionConfirmed?: boolean;
}

export interface ProposalApplyResult {
  result_type: ProposalAcceptResultType;
  result: Record<string, unknown>;
  rollback?: () => Promise<void>;
  /** Updated proposal payload to persist on accept (e.g., memory resulting_memory_id). */
  proposalPayloadPatch?: Record<string, unknown>;
  /** Supersede a proposal that is valid but no longer applies (for example an optimistic-lock miss). */
  finalStatus?: "accepted" | "superseded";
}

export class UnknownProposalApplierError extends Error {
  readonly statusCode = 422;

  constructor(readonly proposalType: string) {
    super(`unsupported proposal type: ${JSON.stringify(proposalType)}`);
    this.name = "UnknownProposalApplierError";
  }
}

export type ProposalApplier = (context: ProposalApplyContext) => Promise<ProposalApplyResult>;

export class ProposalApplierRegistry {
  private readonly schemas=new Map<string,z.ZodType>();
  private readonly appliers = new Map<string, ProposalApplier>();

  register(proposalType: string, applier: ProposalApplier,payloadSchema?:z.ZodType): void {
    if (!proposalType) throw new Error("proposalType must be non-empty");
    if (this.appliers.has(proposalType)) {
      throw new Error(`an applier is already registered for proposal type ${proposalType}`);
    }
    if(payloadSchema){if(!proposalType.startsWith("plugin."))throw new Error("Dynamic schema reserved for plugin namespace");this.schemas.set(proposalType,payloadSchema);}
    this.appliers.set(proposalType, applier);
  }

  get(proposalType: string): ProposalApplier | null {
    return this.appliers.get(proposalType) ?? null;
  }

  registeredTypes(): ReadonlySet<string> {
    return new Set(this.appliers.keys());
  }

  async apply(context: ProposalApplyContext): Promise<ProposalApplyResult> {
    const applier = this.get(context.proposal.proposal_type);
    if (!applier) throw new UnknownProposalApplierError(context.proposal.proposal_type);
    const schema=this.schemas.get(context.proposal.proposal_type);
    if(schema)schema.parse(context.proposal.payload_json);
    else validateProposalPayload(context.proposal.proposal_type, context.proposal.payload_json);
    return applier(context);
  }
}

export interface ProposalApplierContributor {
  applyProposalAppliers(registry: ProposalApplierRegistry): void;
}

export function createDefaultProposalApplierRegistry(
  contributor?: ProposalApplierContributor,
): ProposalApplierRegistry {
  const registry = new ProposalApplierRegistry();
  for (const proposalType of ["memory_create", "memory_update", "memory_archive"]) {
    registry.register(proposalType, applyMemoryProposal);
  }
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
  registerScheduleRequestProposalApplier(registry);
  registerProjectResourceProposalAppliers(registry);
  registerGmailDigestProposalApplier(registry);
  registerGmailSetupProposalApplier(registry);
  registerGmailDelegationProposalApplier(registry);
  registerProjectMemberMailboxApproval(registry);
  registerGmailPrivateReadProposalApplier(registry);
  registerGmailPrivateCheckProposalApplier(registry);
  registerProjectSourceProposalAppliers(registry);
  registerEvolvableAssetPromotionProposalApplier(registry);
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

async function applyMemoryProposal(context: ProposalApplyContext): Promise<ProposalApplyResult> {
  const applied = await new PgMemoryApplyRepository(context.db).applyOnly(
    context.proposal,
    context.userId,
  );

  if (context.proposal.proposal_type !== "memory_archive" && !applied.unchanged) {
    await enqueueMemoryRetrievalEmbeddingBackfill(context);
  }

  const row = await context.db.query<WithAccessLevel<MemoryRow>>(
    `SELECT ${memoryColumnsWithAccess("$2")} FROM memory_entries me WHERE me.id = $1`,
    [applied.memoryId, context.userId],
  );
  const memory = row.rows[0];
  if (!memory) throw new Error("applied memory row not found after applyOnly");
  return {
    result_type: "memory_entry",
    result: { memory: serializeMemoryRow(memory, context.userId) },
    proposalPayloadPatch: applied.finalPayload,
  };
}

async function enqueueMemoryRetrievalEmbeddingBackfill(
  context: ProposalApplyContext,
): Promise<void> {
  // This Job is a required durable effect. Failure must roll back the Memory,
  // provenance and decision with the canonical owner's transaction.
  await enqueueRetrievalEmbeddingBackfillWithQueue(new PgJobQueueRepository(context.db), {
    spaceId: context.proposal.space_id,
    userId: context.requester?.on_behalf_of_user_id ?? context.userId,
    trigger: "memory_proposal_apply",
    proposalId: context.proposal.id,
  });
}
