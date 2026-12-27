import type { z } from "zod";
import type { ServerConfig } from "../../config.js";
import type { ApplyProposal } from "../memory/memoryApplyRepository.js";
import type { Queryable } from "./repository.js";
import type { OperationActor, ProposalAcceptResultType } from "@rainver/protocol";
import { validateProposalPayload } from "./payloadSchemas.js";
export { ProposalPayloadValidationError } from "./payloadSchemas.js";

export interface ProposalApplyContext {
  config: ServerConfig;
  /** Internal policy audit writes join the apply transaction when supplied. */
  auditTransaction?: Queryable;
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
