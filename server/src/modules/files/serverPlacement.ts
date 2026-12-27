import type { ServerConfig } from "../../config.js";
import { withTransaction } from "../../db/tx.js";
import { JobEffectLeaseLost, lockCurrentJobClaim } from "../jobs/effectAuthority.js";
import { JobClaimLostError, JobRetryError, type JobEnvelopeForHandler } from "../jobs/handlerRegistry.js";
import { dbPool, HttpError, type Queryable } from "../routeUtils/common.js";
import { authorizeCommit, commitUpload, type CommitInput } from "./commit.js";
import { findUpload, type UploadRow } from "./ingests.js";
import { enterLockRank, type AccessLock, type GateClosure } from "./locks.js";
import type { FileActor } from "./useSites.js";

/* Gives a file that a job received its place, as the person who asked for it. */

const RETRY_MS = 30_000;

export const refusalCode = (error: HttpError): string =>
  (error.responseBody as { code?: string } | undefined)?.code ?? (error.statusCode === 404 ? "file_not_found" : "file_target_refused");

export interface ServerPlacement {
  kinds: readonly UploadRow["kind"][];
  /** The failure recorded when no attempt succeeds. */
  failure: string;
  /** What decides about the source, for the locks of the commit. */
  source?(tx: Queryable, actor: FileActor, ingest: UploadRow): Promise<GateClosure | undefined>;
  /** Asks the person's right to the source again, with the target's locks held. */
  confirm(tx: Queryable, actor: FileActor, ingest: UploadRow, input: CommitInput): Promise<void>;
  /** Whether the person decides about the place themselves. The file then stays `received`. */
  leftToPerson?(tx: Queryable, actor: FileActor, ingest: UploadRow): Promise<boolean>;
}

export async function placeReceived(
  config: ServerConfig, job: JobEnvelopeForHandler, lockAccess: AccessLock, placement: ServerPlacement,
): Promise<{ state: string; failure_code?: string }> {
  const pool = dbPool(config), id = String(job.payload.ingest_id ?? ""), actor = { spaceId: job.space_id, userId: String(job.user_id ?? "") };
  const claim = async (tx: Queryable) => {
    enterLockRank(tx, "job");
    await lockCurrentJobClaim(tx, job);
  };
  try {
    return await withTransaction(pool, async (tx) => {
      await claim(tx);
      const ingest = await findUpload(tx, actor, id);
      if (!ingest?.open || ingest.state !== "received") return { state: ingest?.state ?? "skipped" };
      const input: CommitInput = { upload_id: id, target: ingest.intent_json.target, resolution: { kind: "new_file" } };
      await authorizeCommit(tx, actor, input, lockAccess, await placement.source?.(tx, actor, ingest));
      await placement.confirm(tx, actor, ingest, input);
      if (await placement.leftToPerson?.(tx, actor, ingest)) return { state: "received" };
      await commitUpload(tx, actor, input, placement.kinds);
      return { state: "committed" };
    });
  } catch (error) {
    if (error instanceof JobClaimLostError || error instanceof JobEffectLeaseLost) throw error;
    const refused = error instanceof HttpError && error.statusCode < 500 && refusalCode(error) !== "operation_conflict";
    if (!refused && job.attempts < job.max_attempts) {
      throw new JobRetryError(error instanceof Error ? error.message : String(error), RETRY_MS, { cause: error });
    }
    const failure = refused ? refusalCode(error) : placement.failure;
    // The bytes go with the next `removeEndedIngests`.
    await withTransaction(pool, async (tx) => {
      await claim(tx);
      enterLockRank(tx, "ingest");
      await tx.query(
        `UPDATE file_ingests SET state = 'failed', failure_code = $2, reserved_bytes = 0, updated_at = now()
          WHERE id = $1 AND state = 'received'`, [id, failure]);
    });
    return { state: "failed", failure_code: failure };
  }
}
