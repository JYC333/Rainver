import type { ServerConfig } from "../../../config.js";
import { getDbPool } from "../../../db/pool.js";
import { PgJobQueueRepository } from "../../jobs/repository.js";
import { writePolicyAudit } from "../../policy/auditWriter.js";
import { JobDeferredError, JobRetryError, type JobEnvelopeForHandler, type JobHandlerRegistry } from "../../jobs/handlerRegistry.js";
import { resolveProviderCommandStore } from "../../providers/commands/store.js";
import { RetrievalEmbeddingStore } from "../index.js";
import { clampEmbeddingBatchLimit } from "../embeddingStore.js";
import { readSpaceRetrievalSettings } from "../settings.js";
import { loadViewerSpaceRole } from "../sourcePolicy.js";
import type { RetrievalObjectRef } from "../types.js";
import { objectsAfterEdit } from "./afterEdit.js";
import {
  DEFAULT_EMBED_BATCH,
  EMBED_CLAIM_TTL_MS,
  EMBED_MAX_ATTEMPTS,
  RETRIEVAL_EMBEDDING_AFTER_EDIT_JOB,
  RETRIEVAL_EMBEDDING_JOB,
  RETRIEVAL_EMBEDDING_TASK,
} from "./config.js";
import { ProviderEmbedder } from "./providerEmbedder.js";
import { RetrievalEmbeddingBackfillService } from "./service.js";
import { nonBlankString } from "../../routeUtils/values.js";

type RetrievalEmbeddingBackfillQueue = Pick<PgJobQueueRepository, "enqueue" | "joinPending">;

interface RetrievalEmbeddingBackfillEnqueueInput {
  spaceId: string;
  /** Whose action queued the backfill; it spends as theirs. */
  userId: string;
  batchLimit?: number;
  priority?: number;
  maxAttempts?: number;
  trigger?: string | null;
  proposalId?: string | null;
}

interface RetrievalEmbeddingBackfillEnqueueResult {
  jobId: string;
  /** True when an already-queued backfill of this Space was reused. */
  deduped?: boolean;
}

export async function enqueueRetrievalEmbeddingBackfill(
  config: ServerConfig,
  input: RetrievalEmbeddingBackfillEnqueueInput,
): Promise<RetrievalEmbeddingBackfillEnqueueResult | null> {
  if (!config.databaseUrl) return null;
  return enqueueRetrievalEmbeddingBackfillWithQueue(
    new PgJobQueueRepository(getDbPool(config.databaseUrl)),
    input,
  );
}

export async function resetRetrievalEmbeddingsForSpace(
  config: ServerConfig,
  spaceId: string,
): Promise<number> {
  if (!config.databaseUrl) return 0;
  return new RetrievalEmbeddingStore(getDbPool(config.databaseUrl)).resetEmbeddingsForSpace(spaceId);
}

export async function enqueueRetrievalEmbeddingBackfillWithQueue(
  queue: RetrievalEmbeddingBackfillQueue,
  input: RetrievalEmbeddingBackfillEnqueueInput,
): Promise<RetrievalEmbeddingBackfillEnqueueResult> {
  // A waiting backfill for this Space and payer is reused rather than
  // duplicated. A running one already claimed its batch, so chunks written
  // after it started still need a fresh Job. Race-tolerant: a rare double
  // insert just yields two Jobs, which the claim model handles safely.
  const of = { space_id: input.spaceId, user_id: input.userId, job_type: RETRIEVAL_EMBEDDING_JOB };
  const waiting = await queue.joinPending(of, job =>
    // One that waits for claims to end is due now; one that failed keeps the time it is to try again.
    job.attempts === 0 && new Date(job.scheduled_at).getTime() > Date.now() ? { scheduled_at: new Date() } : {});
  if (waiting) return { jobId: waiting, deduped: true };
  const job = await queue.enqueue({
    ...of,
    priority: input.priority ?? -10,
    max_attempts: input.maxAttempts ?? 3,
    payload: {
      space_id: input.spaceId,
      batch_limit: input.batchLimit ?? DEFAULT_EMBED_BATCH,
      trigger: input.trigger ?? null,
      proposal_id: input.proposalId ?? null,
    },
  });
  return { jobId: job.id };
}

/** How long an edit's Job waits after a failed attempt, times the attempt: nobody else comes back for its objects. */
const AFTER_EDIT_RETRY_MS = 10 * 60_000;

/**
 * Handles both embedding Jobs: the backfill of a whole Space, and that of the
 * objects an edit changed (`embedAfterEdit`). `space_id` is authoritative from the job
 * envelope (never the free-form payload); a mismatching payload space_id is a
 * boundary violation and fails closed. The external embedding call runs inside
 * the service with no open transaction, per the External Call Boundary.
 */
export function registerRetrievalEmbeddingHandler(
  registry: JobHandlerRegistry,
  config: ServerConfig,
): void {
  if (!config.databaseUrl) return;
  const db = getDbPool(config.databaseUrl);
  let store: ReturnType<typeof resolveProviderCommandStore>;
  registry.registerWorkerSetup(() => { store = resolveProviderCommandStore(config); });
  const embed = async (job: JobEnvelopeForHandler, objects: RetrievalObjectRef[] | null): Promise<Record<string, unknown>> => {
    const spaceId = job.space_id;
    if (!spaceId) throw new Error(`${job.job_type} missing envelope space_id`);
    const payloadSpaceId = nonBlankString(job.payload.space_id);
    if (payloadSpaceId && payloadSpaceId !== spaceId) {
      throw new Error(`${job.job_type} payload space_id does not match envelope space_id`);
    }
    const batchLimit = clampEmbeddingBatchLimit(numberValue(job.payload.batch_limit) ?? DEFAULT_EMBED_BATCH);
    const userId = job.user_id;
    if (!userId) throw new Error(`${job.job_type} missing envelope user_id`);
    const retrievalSettings = await readSpaceRetrievalSettings(db, spaceId);
    const egressPolicy = { externalEgressEnabled: retrievalSettings.externalEgressEnabled };
    const service = new RetrievalEmbeddingBackfillService(
      db,
      // A person's action queued this, so it spends as theirs for as long as
      // they are still a member of the Space whose content it indexes.
      new ProviderEmbedder(store, null, egressPolicy, { subject_user_id: userId }, {
        kind: "setup",
        setup: "retrieval_embedding",
        record_id: job.job_id,
        user_id: userId,
        still_authorized: async () => (await loadViewerSpaceRole(db, spaceId, userId)) !== null,
      }),
      async (event) => {
        await writePolicyAudit(config.databaseUrl!, {
          space_id: spaceId,
          actor_type: "job",
          actor_id: job.job_id,
          actor_ref_json: { job_type: job.job_type },
          action: "retrieval.embedding",
          resource_type: "retrieval_chunks",
          resource_id: null,
          decision: "allow",
          risk_level: "low",
          required_approver_role: null,
          approval_capability: null,
          policy_rule_id: "retrieval_embedding_backfill",
          policy_source: "retrieval_embedding",
          policy_id: null,
          audit_code: "retrieval_embedding.backfill",
          run_id: null,
          proposal_id: nonBlankString(job.payload.proposal_id),
          metadata_json: {
            task: RETRIEVAL_EMBEDDING_TASK,
            model: event.model,
            dimensions: event.dimensions,
            scanned: event.scanned,
            input_count: event.inputCount,
            embedded: event.embedded,
            skipped: event.skipped,
            trigger: nonBlankString(job.payload.trigger),
          },
          created_at: new Date().toISOString(),
        });
      },
    );
    const result = await service.backfillSpace(spaceId, {
      batchLimit,
      embeddingDimensions: retrievalSettings.embeddingDimensions,
      // Skip provider egress entirely when the space disables it.
      externalEgressEnabled: retrievalSettings.externalEgressEnabled,
      objects,
    });
    // A full batch may leave eligible chunks. Yield to the Job worker and
    // resume the same durable Job without spending a failure attempt. Blocked
    // chunks and invalid vectors still advance via the store's policy and cap.
    if (result.scanned === batchLimit) {
      throw new JobDeferredError("Embedding backfill has another batch to scan", 100);
    }
    // Chunks a worker that died still holds are nobody's until its claim ends.
    // Once it has ended they are taken a few at a time: while that gets on, the next few are due now.
    const claimsEnd = await new RetrievalEmbeddingStore(db).claimsEnd(spaceId, EMBED_CLAIM_TTL_MS, EMBED_MAX_ATTEMPTS, objects, result.scanned > 0);
    if (claimsEnd) throw new JobDeferredError("Embedding waits for chunks another worker holds", Math.max(100, claimsEnd.getTime() - Date.now() + 1_000));
    return result as unknown as Record<string, unknown>;
  };
  registry.register(RETRIEVAL_EMBEDDING_JOB, job => embed(job, null));
  registry.register(RETRIEVAL_EMBEDDING_AFTER_EDIT_JOB, async job => {
    const objects = objectsAfterEdit(job.payload);
    try { return await embed(job, objects); } catch (error) {
      if (error instanceof JobDeferredError) throw error;
      throw new JobRetryError(error instanceof Error ? error.message : String(error), AFTER_EDIT_RETRY_MS * job.attempts, { cause: error });
    }
  });
}

function numberValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.floor(value);
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
    return Math.floor(Number(value));
  }
  return null;
}

/**
 * A changed embedding chain invalidates the Space's vectors: reset them and
 * queue (or reuse a queued) backfill in the caller's transaction, so the
 * policy change, the reset and the Job commit together.
 */
export async function resetAndQueueRetrievalEmbeddingsIn(
  db: import("../../routeUtils/common.js").Queryable,
  input: { spaceId: string; userId: string; trigger: string },
): Promise<void> {
  await new RetrievalEmbeddingStore(db).resetEmbeddingsForSpace(input.spaceId);
  await enqueueRetrievalEmbeddingBackfillWithQueue(new PgJobQueueRepository(db), input);
}
