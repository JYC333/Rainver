import type { ProposalApplierRegistry, ProposalApplyContext, ProposalApplyResult } from "../proposals/applierRegistry.js";
import { PgMemoryApplyRepository } from "./memoryApplyRepository.js";
import { memoryColumnsWithAccess, serializeMemoryRow, type MemoryRow } from "./repository.js";
import type { WithAccessLevel } from "../access/contentAccessTypes.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { enqueueRetrievalEmbeddingBackfillWithQueue } from "../retrieval/embedding/job.js";

export function registerMemoryProposalAppliers(registry: ProposalApplierRegistry): void {
  for (const proposalType of ["memory_create", "memory_update", "memory_archive"]) {
    registry.register(proposalType, applyMemoryProposal);
  }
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
