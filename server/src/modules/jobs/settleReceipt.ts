import type { Pool } from "../../db/pool.js";
import { postgresSqlstate } from "../../db/postgresErrors.js";
import { withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { JobEffectLeaseLost } from "./effectAuthority.js";
import type { JobEnvelopeForHandler } from "./handlerRegistry.js";
import { PgJobQueueRepository } from "./repository.js";

export class JobReceiptConfirmationError extends Error {
  readonly sqlstate: string | null;
  readonly category: ReturnType<typeof confirmationFailureCategory>;

  constructor(jobId: string, cause: unknown) {
    super(`Job ${jobId} terminal receipt confirmation failed`, { cause });
    this.sqlstate = postgresSqlstate(cause);
    this.category = confirmationFailureCategory(this.sqlstate, cause);
  }
}

function confirmationFailureCategory(sqlstate: string | null, cause: unknown) {
  if (sqlstate?.startsWith("08")) return "connection";
  if (sqlstate?.startsWith("40") || sqlstate === "55P03") return "conflict";
  if (sqlstate === "57014") return "query_cancelled";
  if (sqlstate === "57P01" || sqlstate === "57P02" || sqlstate === "57P03") return "server_unavailable";
  if (sqlstate?.startsWith("53")) return "resources";
  if (sqlstate) return "database_other";
  const code = (cause as { code?: unknown } | null)?.code;
  if (code === "ECONNRESET" || code === "ECONNREFUSED" || code === "ETIMEDOUT" || code === "EPIPE") return "connection";
  return "unknown";
}

/** The caller builds the authorized receipt and locks its current claim in the
 * domain's lock order. A lost COMMIT acknowledgement only triggers a read,
 * waiting for the original transaction to finish before checking its receipt. */
export async function settleJobReceipt<T extends Record<string, unknown>>(
  pool: Pool,
  job: JobEnvelopeForHandler,
  build: (tx: Queryable) => Promise<T>,
): Promise<T> {
  let written: { receipt: T } | undefined;
  try {
    return await withQueryableTransaction(pool, async tx => {
      const receipt = await build(tx);
      if (!await new PgJobQueueRepository(tx).completeJob(job.job_id, receipt, job.worker_id)) {
        throw new JobEffectLeaseLost();
      }
      written = { receipt };
      return receipt;
    });
  } catch (error) {
    if (!written) throw error;
    const { receipt } = written;
    const confirmed = await withQueryableTransaction(pool, async tx => {
      // Wait for any in-flight settlement before taking the receipt snapshot.
      const locked = await tx.query("SELECT id FROM jobs WHERE id=$1 AND space_id=$2 FOR SHARE", [job.job_id, job.space_id]);
      return locked.rows.length === 1 && new PgJobQueueRepository(tx).confirmCompletedJob(
        job.job_id, receipt, job.worker_id, job.attempts,
      );
    }).catch((cause: unknown) => { throw new JobReceiptConfirmationError(job.job_id, cause); });
    if (confirmed) return receipt;
    throw error;
  }
}
