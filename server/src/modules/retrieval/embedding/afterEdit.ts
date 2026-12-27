import type { Queryable } from "../../routeUtils/common.js";
import { PgJobQueueRepository } from "../../jobs/repository.js";
import { readProviderTaskChain } from "../../providers/commands/store.js";
import { refKey, type ProjectedObject } from "../projectionRows.js";
import { readSpaceRetrievalSettings } from "../settings.js";
import type { RetrievalObjectRef } from "../types.js";
import { DEFAULT_EMBED_BATCH, RETRIEVAL_EMBEDDING_AFTER_EDIT_JOB, RETRIEVAL_EMBEDDING_TASK } from "./config.js";

/**
 * How long nobody may have edited before new text is embedded. The embedding service charges for each call, and an
 * editor saves at every pause in typing: a call per save would pay for texts nobody ever sees again.
 */
export const EMBED_AFTER_EDIT_QUIET_MS = 60_000;

/** The longest new text waits for that, counted from the first edit a Job waits for: someone may write for an hour. */
export const EMBED_AFTER_EDIT_MAX_WAIT_MS = 10 * 60_000;

/** Objects one Job names. Those past it go to a further Job of their own; it never becomes a backfill of the Space. */
export const EMBED_AFTER_EDIT_MAX_OBJECTS = 100;

/**
 * Has the text that an edit left without vectors embedded once the editing pauses, or after the longest wait. One Job
 * waits per Space and person; a further edit adds its objects to it and puts it off again. It embeds those objects only:
 * text elsewhere in the Space without vectors is left to an explicit backfill (`enqueueRetrievalEmbeddingBackfill`).
 *
 * Nothing is queued for text that kept its vectors, nor in a Space with no embedding service set or that lets nothing
 * out. Whether the person may spend on it is judged when it runs, as for every backfill. It fails with the index refresh
 * it belongs to: a caller whose edit must not fail over the index wraps this too.
 *
 * `userId` is who made the edit; one that nobody made is the object's owner's, as for Sources.
 */
export async function embedAfterEdit(
  db: Queryable, spaceId: string, userId: string | null, trigger: string, indexed: readonly (ProjectedObject | null)[],
): Promise<void> {
  const waiting = new Map<string, Map<string, RetrievalObjectRef>>();
  for (const object of indexed) {
    const payer = object && object.unembedded > 0 ? userId ?? object.ownerUserId : null;
    if (!payer) continue;
    if (!waiting.has(payer)) waiting.set(payer, new Map());
    waiting.get(payer)!.set(refKey(object!.ref), object!.ref);
  }
  if (!waiting.size) return;
  if (!await readProviderTaskChain(db, spaceId, RETRIEVAL_EMBEDDING_TASK)) return;
  if (!(await readSpaceRetrievalSettings(db, spaceId)).externalEgressEnabled) return;
  const queue = new PgJobQueueRepository(db);
  for (const [payer, objects] of waiting) await queueObjects(queue, spaceId, payer, trigger, [...objects.values()]);
}

async function queueObjects(queue: PgJobQueueRepository, spaceId: string, userId: string, trigger: string, objects: RetrievalObjectRef[]): Promise<void> {
  const of = { space_id: spaceId, user_id: userId, job_type: RETRIEVAL_EMBEDDING_AFTER_EDIT_JOB };
  const now = Date.now(), paused = now + EMBED_AFTER_EDIT_QUIET_MS;
  let left = objects;
  await queue.joinPending(of, job => {
    // One waiting to try again keeps its own time. One that runs already may have read the text before this edit.
    if (job.attempts > 0) return null;
    const named = new Map(objectsAfterEdit(job.payload_json).map(ref => [refKey(ref), ref]));
    const others: RetrievalObjectRef[] = [];
    for (const ref of objects) {
      if (named.has(refKey(ref)) || named.size < EMBED_AFTER_EDIT_MAX_OBJECTS) named.set(refKey(ref), ref);
      else others.push(ref);
    }
    if (others.length === objects.length) return null;
    left = others;
    return {
      scheduled_at: new Date(Math.min(paused, new Date(job.created_at).getTime() + EMBED_AFTER_EDIT_MAX_WAIT_MS)),
      payload: { objects: [...named.values()] },
    };
  });
  for (let start = 0; start < left.length; start += EMBED_AFTER_EDIT_MAX_OBJECTS) {
    await queue.enqueue({
      ...of, priority: -10, max_attempts: 3, scheduled_at: new Date(paused),
      payload: { space_id: spaceId, batch_limit: DEFAULT_EMBED_BATCH, trigger, objects: left.slice(start, start + EMBED_AFTER_EDIT_MAX_OBJECTS) },
    }, new Date(now));
  }
}

/** The objects such a Job names. One that names none is malformed, and must not pass for the whole Space. */
export function objectsAfterEdit(payload: Record<string, unknown> | null): RetrievalObjectRef[] {
  const objects = payload?.objects;
  if (!Array.isArray(objects) || !objects.length || !objects.every(isRef)) throw new Error(`${RETRIEVAL_EMBEDDING_AFTER_EDIT_JOB} names no objects`);
  return objects;
}

function isRef(value: unknown): value is RetrievalObjectRef {
  const ref = value as Partial<RetrievalObjectRef> | null;
  return typeof ref?.objectType === "string" && typeof ref.objectId === "string";
}
