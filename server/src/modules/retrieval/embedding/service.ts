import { noteAgentReadableIds } from "../../access/noteAgentPrivacy.js";
import { createHash, randomUUID } from "node:crypto";
import { RetrievalEmbeddingStore } from "../index.js";
import type { EmbeddingPolicyGeneration, PendingChunk } from "../embeddingStore.js";
import type { Queryable } from "../../routeUtils/common.js";
import {
  EMBED_CLAIM_TTL_MS,
  DEFAULT_EMBED_DIMENSIONS,
  EMBED_MAX_ATTEMPTS,
  DEFAULT_EMBED_BATCH,
} from "./config.js";
import type { RetrievalObjectRef } from "../types.js";
import { retrievalEgressAllowed, type RetrievalEgressPolicy } from "../egress/egressPolicy.js";
import {
  loadSourcePolicySnapshots,
  sourceConnectionIdsFromJson,
  sourceEgressPoliciesForSnapshots,
} from "../index.js";

/**
 * Generates embeddings for a batch of chunk texts. The model name is reported
 * back so the store can record which model produced each vector (model-change
 * staleness). Implementations call a model provider, so they run OUTSIDE any DB
 * transaction (see backfillSpace).
 */
export interface RetrievalEmbedder {
  embed(
    spaceId: string,
    texts: string[],
    opts?: { dimensions?: number },
  ): Promise<{ vectors: number[][]; model: string }>;
}

interface BackfillResult {
  scanned: number;
  embedded: number;
  skipped: number;
  model: string | null;
}

export interface RetrievalEmbeddingAuditEvent {
  spaceId: string;
  model: string;
  dimensions: number;
  scanned: number;
  inputCount: number;
  embedded: number;
  skipped: number;
}

type RetrievalEmbeddingAudit = (event: RetrievalEmbeddingAuditEvent) => Promise<void>;

/**
 * Async embedding backfill over `retrieval_chunks`. Selects chunks with no
 * embedding, runs the (external) embedder once for the batch OUTSIDE any
 * transaction, then writes each vector in its own short statement. A projection
 * never blocks on this: chunks simply stay un-embedded until a backfill runs.
 */
export class RetrievalEmbeddingBackfillService {
  constructor(
    private readonly db: Queryable,
    private readonly embedder: RetrievalEmbedder,
    private readonly audit?: RetrievalEmbeddingAudit,
  ) {}

  async backfillSpace(
    spaceId: string,
    opts: {
      batchLimit?: number; embeddingDimensions?: number; externalEgressEnabled?: boolean;
      /** Embed only the chunks of these objects; without it, whatever the Space has no vector for. */
      objects?: readonly RetrievalObjectRef[] | null;
    } = {},
  ): Promise<BackfillResult> {
    const embeddingDimensions = opts.embeddingDimensions ?? DEFAULT_EMBED_DIMENSIONS;
    // If the space disables external egress, embedding (which sends chunk text
    // to a provider) is skipped entirely. No chunks are claimed, and the
    // vector arm degrades to the deterministic arms. The job handler resolves
    // the space switch. A direct caller that omits it allows egress.
    const egressPolicy: RetrievalEgressPolicy = { externalEgressEnabled: opts.externalEgressEnabled ?? true };
    if (!egressPolicy.externalEgressEnabled) {
      return { scanned: 0, embedded: 0, skipped: 0, model: null };
    }
    const store = new RetrievalEmbeddingStore(this.db);
    const claimId = randomUUID();
    const staleBefore = new Date(Date.now() - EMBED_CLAIM_TTL_MS);
    const policyGeneration = await embeddingPolicyGeneration(this.db, spaceId, egressPolicy);
    const pending = await store.claimPendingChunks(
      spaceId,
      opts.batchLimit ?? DEFAULT_EMBED_BATCH,
      claimId,
      staleBefore,
      EMBED_MAX_ATTEMPTS,
      policyGeneration,
      opts.objects,
    );
    // Whatever fails from here on gives the chunks back, rather than holding them until the claim ends.
    try {
      return await this.embedClaimed(store, { spaceId, claimId, pending, embeddingDimensions, egressPolicy, policyGeneration });
    } catch (error) {
      await this.releaseClaimAfterFailure(store, spaceId, claimId);
      throw error;
    }
  }

  private async embedClaimed(
    store: RetrievalEmbeddingStore,
    { spaceId, claimId, pending, embeddingDimensions, egressPolicy, policyGeneration }: {
      spaceId: string; claimId: string; pending: PendingChunk[]; embeddingDimensions: number;
      egressPolicy: RetrievalEgressPolicy; policyGeneration: EmbeddingPolicyGeneration;
    },
  ): Promise<BackfillResult> {
    const egressPolicyWithSources = await this.egressPolicyForPendingChunks(spaceId, pending, egressPolicy);
    const noteIds = pending.filter(chunk => chunk.object_type === "note").map(chunk => chunk.object_id);
    const availableNotes = await noteAgentReadableIds(this.db, spaceId, [...new Set(noteIds)]);
    const eligible = pending.filter((chunk) =>
      (chunk.object_type !== "note" || availableNotes.has(chunk.object_id)) && retrievalEgressAllowed({
        object_type: chunk.object_type,
        object_id: chunk.object_id,
        source_connection_ids: sourceConnectionIdsFromJson(chunk.source_connection_ids_json),
      }, egressPolicyWithSources),
    );
    const eligibleIds = new Set(eligible.map((chunk) => chunk.id));
    await store.markEmbeddingBlocked(
      pending.filter((chunk) => !eligibleIds.has(chunk.id)).map((chunk) => chunk.id),
      spaceId,
      claimId,
      policyGeneration,
    );
    if (eligible.length === 0) {
      return { scanned: pending.length, embedded: 0, skipped: pending.length, model: null };
    }

    // External model call happens here, with no open transaction held.
    const { vectors, model } = await this.embedder.embed(
      spaceId,
      eligible.map((chunk) => chunk.plain_text),
      { dimensions: embeddingDimensions },
    );

    let embedded = 0;
    let wrongDim: number | null = null;
    for (let i = 0; i < eligible.length; i += 1) {
      const vector = vectors[i];
      // A missing or wrong-dimension vector (model misconfig) cannot be used
      // for this space's current vector arm. Don't crash the batch: record a
      // per-chunk failure (bumps the attempt count toward the cap) so a poison
      // chunk stops being retried.
      if (!Array.isArray(vector) || vector.length !== embeddingDimensions) {
        if (Array.isArray(vector)) wrongDim = vector.length;
        await store.markEmbeddingFailure(eligible[i]!.id, spaceId, claimId);
        continue;
      }
      if (await store.writeEmbedding(eligible[i]!.id, spaceId, vector, model, embeddingDimensions, claimId)) {
        embedded += 1;
      }
    }
    // A consistent wrong dimension means the configured model and the embedding
    // column disagree — surface it; otherwise nothing would ever embed silently.
    if (embedded === 0 && wrongDim !== null) {
      process.stderr.write(
        `[retrieval.embedding] model '${model}' returned ${wrongDim}-dim vectors but the ` +
          `space expects ${embeddingDimensions}-dim vectors; no chunks embedded. ` +
          `Check the embedding model or the space retrieval setting.\n`,
      );
    }
    const skipped = pending.length - embedded;
    await this.writeAudit({
      spaceId,
      model,
      scanned: pending.length,
      inputCount: eligible.length,
      embedded,
      skipped,
      dimensions: embeddingDimensions,
    });
    return { scanned: pending.length, embedded, skipped, model };
  }

  private async writeAudit(event: RetrievalEmbeddingAuditEvent): Promise<void> {
    if (!this.audit) return;
    try {
      await this.audit(event);
    } catch (error) {
      process.stderr.write(
        `[retrieval.embedding] policy audit write failed: ${String((error as Error)?.message ?? error)}\n`,
      );
    }
  }

  private async egressPolicyForPendingChunks(
    spaceId: string,
    pending: readonly { source_connection_ids_json: unknown }[],
    base: RetrievalEgressPolicy,
  ): Promise<RetrievalEgressPolicy> {
    const sourceIds = uniqueSourceConnectionIds(pending);
    if (sourceIds.length === 0) return base;
    const snapshots = await loadSourcePolicySnapshots(this.db, spaceId, sourceIds);
    // No `payloadSourceConnectionIds`: this policy filters chunk by chunk, so
    // each chunk is judged on its own sources. Naming the whole claimed batch
    // as every chunk's payload would let one restricted source withhold all of
    // them.
    return {
      ...base,
      sourcePolicies: sourceEgressPoliciesForSnapshots(snapshots),
    };
  }

  private async releaseClaimAfterFailure(
    store: RetrievalEmbeddingStore,
    spaceId: string,
    claimId: string,
  ): Promise<void> {
    try {
      await store.releaseEmbeddingClaim(spaceId, claimId);
    } catch (error) {
      process.stderr.write(
        `[retrieval.embedding] claim release failed: ${String((error as Error)?.message ?? error)}\n`,
      );
    }
  }
}

/**
 * The egress state embedding is gated on, in the opaque form the engine store
 * compares: a digest of the Space-wide switch, and one digest per Source
 * connection of the Space (its owner, status, deletion, consent and policy).
 */
async function embeddingPolicyGeneration(db: Queryable, spaceId: string, policy: RetrievalEgressPolicy): Promise<EmbeddingPolicyGeneration> {
  const connections = await db.query<{ id: string; digest: string }>(
    `SELECT id, md5(concat_ws(':', id, owner_user_id, status, deleted_at::text, consent_json::text, policy_json::text)) AS digest
       FROM source_connections
      WHERE space_id = $1`,
    [spaceId],
  );
  return {
    frame: createHash("sha256")
      .update(JSON.stringify({ external: policy.externalEgressEnabled, destination: policy.destination ?? "external_provider" }))
      .digest("hex"),
    connectionDigests: Object.fromEntries(connections.rows.map((row) => [row.id, row.digest])),
  };
}

function uniqueSourceConnectionIds(pending: readonly { source_connection_ids_json: unknown }[]): string[] {
  const out: string[] = [];
  for (const chunk of pending) {
    for (const sourceId of sourceConnectionIdsFromJson(chunk.source_connection_ids_json)) {
      if (!out.includes(sourceId)) out.push(sourceId);
    }
  }
  return out;
}
