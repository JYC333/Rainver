import type { RegisteredSystemActionDefinition } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { lockActivePerson } from "../access/activePerson.js";
import { JobDeferredError, JobRetryError, type JobEnvelopeForHandler, type JobHandlerRegistry } from "../jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { isSpaceOwnerOrAdminIn } from "../routeUtils/access.js";
import { withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { hidden } from "../systemActions/operations/errors.js";
import type { OperationRegistration } from "../systemActions/operations/types.js";
import { enqueueRetrievalEmbeddingBackfillWithQueue } from "./embedding/job.js";
import { RetrievalProjectionService } from "./projectionService.js";
import type { RetrievalRegistry } from "./registry.js";
import { RebuildHeldUpError, type RebuildProgress } from "./spaceRebuild.js";

/**
 * The rebuild of a Space's index for one domain, as a background Job. Each domain has a Job type of its own, so what is
 * asked for one never waits for, or passes for, what is asked for another.
 */
export type ReindexDomain = "knowledge" | "memory" | "source";
export const retrievalReindexJob = (domain: ReindexDomain): string => `${domain}_retrieval_reindex`;

/** A rebuild that others held up, or whose worker died, goes on where it stopped this many times before it fails. */
const MAX_ATTEMPTS = 8;
const HELD_UP_RETRY_MS = 30_000;
const EARLIER_REBUILD_WAIT_MS = 5_000;

/**
 * Queues a rebuild and returns its Job. One that this person has waiting, not started yet, is reused. One that has
 * started may be past what this request is about, so another waits behind it.
 */
export async function enqueueRetrievalReindex(db: Queryable, domain: ReindexDomain, of: { spaceId: string; userId: string }): Promise<string> {
  const job = { space_id: of.spaceId, user_id: of.userId, job_type: retrievalReindexJob(domain) };
  return withQueryableTransaction(db, async tx => {
    // Until this commits: the rebuilds of a Space become visible in the order of their `created_at` (`waitsForEarlier`).
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${job.job_type}:${of.spaceId}`]);
    const queue = new PgJobQueueRepository(tx);
    const waiting = await queue.joinPending(job, ({ attempts, payload_json }) => attempts === 0 && !payload_json.progress ? {} : null);
    if (waiting) return waiting;
    // Later than the last, also within the same millisecond.
    const last = (await tx.query<{ at: Date | null }>(
      "SELECT max(created_at) AS at FROM jobs WHERE space_id = $1 AND job_type = $2 AND status IN ('pending', 'claimed', 'running')", [of.spaceId, job.job_type],
    )).rows[0]?.at;
    const now = new Date(Math.max(Date.now(), last ? new Date(last).getTime() + 1 : 0));
    return (await queue.enqueue({ ...job, priority: -10, max_attempts: MAX_ATTEMPTS, payload: { space_id: of.spaceId }, scheduled_at: new Date() }, now)).id;
  });
}

/** The command that asks for it. Its receipt names the Job; the counts are the Job's result. */
export function retrievalReindexRegistration(
  definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>, domain: ReindexDomain,
): OperationRegistration {
  return {
    definition: definitions.get(`${domain}.retrieval.reindex`)!,
    successStatus: 202,
    async resolve(_db, _raw, a) {
      return { authority: `${domain}_retrieval_reindex:${a.space_id}`, targets: {}, resourceType: "space", resourceId: a.space_id };
    },
    async authorize(db, _raw, a) {
      if (!await mayRebuild(db, a.space_id, a.on_behalf_of_user_id!)) throw hidden();
    },
    async authorizeResult(db, raw, a) {
      if ((raw as { space_id: string }).space_id !== a.space_id || !await isSpaceOwnerOrAdminIn(db, a.space_id, a.on_behalf_of_user_id!)) throw hidden();
    },
    async execute(db, _raw, a) {
      const id = await enqueueRetrievalReindex(db, domain, { spaceId: a.space_id, userId: a.on_behalf_of_user_id! });
      return { id, space_id: a.space_id, job_id: id, status: "pending" as const };
    },
  };
}

export function registerRetrievalReindexJob(jobs: JobHandlerRegistry, config: ServerConfig, domain: ReindexDomain, registry: RetrievalRegistry): void {
  if (!config.databaseUrl) return;
  const db = getDbPool(config.databaseUrl);
  jobs.register(retrievalReindexJob(domain), async job => {
    const spaceId = job.space_id, userId = job.user_id;
    if (!userId) throw new Error(`${job.job_type} missing envelope user_id`);
    if (await waitsForEarlier(db, job)) throw new JobDeferredError("Waits for an earlier rebuild of this index to end", EARLIER_REBUILD_WAIT_MS);
    // Whoever asked for it may have lost the right to since.
    const asOwner = <T>(work: (tx: Queryable) => Promise<T>) => withQueryableTransaction(db, async tx => {
      if (!await mayRebuild(tx, spaceId, userId)) throw new Error("Whoever asked for this rebuild is no longer an owner or admin of the Space");
      return work(tx);
    });
    await asOwner(async () => undefined);
    const queue = new PgJobQueueRepository(db);
    try {
      const reindexed = await new RetrievalProjectionService(db, registry).reindexAll(spaceId, {
        from: job.payload.progress as RebuildProgress | undefined,
        // Refused once another worker has the Job: two never rebuild the same index side by side.
        onProgress: progress => queue.recordProgress(job, { progress }),
      });
      const backfill = await asOwner(tx => enqueueRetrievalEmbeddingBackfillWithQueue(new PgJobQueueRepository(tx), { spaceId, userId, trigger: job.job_type }));
      return { reindexed, embedding_backfill_job_id: backfill.jobId };
    } catch (error) {
      if (error instanceof RebuildHeldUpError) throw new JobRetryError(error.message, HELD_UP_RETRY_MS * job.attempts, { cause: error });
      throw error;
    }
  });
}

async function mayRebuild(db: Queryable, spaceId: string, userId: string): Promise<boolean> {
  await lockActivePerson(db, spaceId, userId);
  return isSpaceOwnerOrAdminIn(db, spaceId, userId);
}

/** One rebuild of an index at a time, the earliest first; one that waits to go on counts as well. */
async function waitsForEarlier(db: Queryable, job: JobEnvelopeForHandler): Promise<boolean> {
  return (await db.query(
    `SELECT 1 FROM jobs mine JOIN jobs earlier ON earlier.space_id = mine.space_id AND earlier.job_type = mine.job_type
      WHERE mine.id = $1 AND earlier.status IN ('pending', 'claimed', 'running') AND earlier.created_at < mine.created_at
      LIMIT 1`,
    [job.job_id],
  )).rows.length > 0;
}
