import { excerptHead } from "../../../text.js";
import type {
  CustomSourceHandlerInput,
  CustomSourcePolicyEnvelope,
} from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import { withQueryableTransaction, type Queryable } from "../../routeUtils/common.js";
import {
  HANDLER_VERSION_COLUMNS,
  PgCustomSourceHandlerRepository,
  type HandlerVersionRow,
} from "./customSourceHandlerRepository.js";
import { cleanupSourceExecutionFiles, evaluateCustomSourceExecutionBlockReason } from "../sourceExecutionPolicy.js";
import { executeCustomSourceHandler } from "./customSourceHandlerExecution.js";
import { CustomSourceMaterializationService } from "./customSourceMaterializer.js";
import { emitSourcePostProcessingEvent } from "../postProcessing/eventEmitter.js";
import { enqueueItemsForAnnotation } from "../../sourceAnnotation/index.js";
import { fetchCustomSourceEndpointHtml } from "./customSourceEndpointFetch.js";
import type { OutboundGuard } from "../outboundUrlSafety.js";
import { CustomSourceCredentialService } from "./customSourceCredentialService.js";
import { rescheduleSourceChannelScanAfterRun } from "../sourceConnectionScheduler.js";

interface QueuedRunRow {
  id: string;
  space_id: string;
  source_connection_id: string;
  source_channel_id: string;
  handler_version_id: string;
  extraction_job_id: string | null;
}

/** Repair a Handler that persisted its terminal receipt before its partner ExtractionJob. */
export async function reconcileTerminalCustomSourceScans(db: Queryable, limit: number): Promise<void> {
  await withQueryableTransaction(db, async tx => {
    const repaired = await tx.query<QueuedRunRow & { completed_at: Date; items_created: number; status: string }>(
      `WITH stranded AS (
         SELECT cr.id, cr.space_id, cr.source_connection_id, cr.handler_version_id, cr.extraction_job_id,
                cr.status, cr.completed_at, cr.failure_class, ej.metadata_json->>'source_channel_id' AS source_channel_id,
                COALESCE((cr.validation_result_json->>'items_created')::int, 0) AS items_created,
                COALESCE((cr.validation_result_json->>'items_updated')::int, 0) AS items_updated
           FROM source_handler_runs cr JOIN extraction_jobs ej ON ej.id=cr.extraction_job_id AND ej.space_id=cr.space_id
          WHERE cr.status IN ('succeeded','failed','blocked','validation_failed') AND ej.status IN ('pending','running')
            AND cr.completed_at < now() - interval '1 minute'
          ORDER BY cr.completed_at, cr.id LIMIT $1 FOR UPDATE OF ej SKIP LOCKED
       ) UPDATE extraction_jobs ej SET status=CASE WHEN s.status='succeeded' THEN 'succeeded' ELSE 'failed' END,
           completed_at=s.completed_at, items_seen=s.items_created+s.items_updated, items_created=s.items_created,
           items_updated=s.items_updated, error_code=s.failure_class
         FROM stranded s WHERE ej.id=s.extraction_job_id RETURNING s.*`, [limit]);
    for (const row of repaired.rows) {
      await rescheduleSourceChannelScanAfterRun(tx, { channelId: row.source_channel_id, completedAt: new Date(row.completed_at).toISOString() });
      if (row.status !== "succeeded" || row.items_created === 0) continue;
      const input = { spaceId: row.space_id, sourceChannelId: row.source_channel_id, sourceConnectionId: row.source_connection_id, newItemCount: row.items_created };
      await emitSourcePostProcessingEvent(tx, input);
      await enqueueItemsForAnnotation(tx, input);
    }
  });
}

/**
 * Mirrors `processPendingSourceJobs` (scheduler/backgroundServices.ts) for
 * `source_handler_runs` rows queued by `enqueueDueCustomSourceHandlerRuns`.
 * The handler process itself never calls `fetch` (the sandbox bootstrap
 * blocks it unconditionally) — this worker fetches `endpoint_url` in
 * trusted server code and hands the HTML to the handler through
 * `input.json.source.config.fetched_html`, then runs the sandboxed handler
 * and materializes validated output via `CustomSourceMaterializationService`.
 */
export async function runPendingCustomSourceHandlerRuns(
  db: Queryable,
  config: ServerConfig,
  batchLimit = 10,
  /**
   * The outbound boundary live fetches go through. Production leaves it out and
   * gets the instance's guard; a test supplies one pinned at its own fixture
   * server, because the guard refuses loopback by design.
   */
  guard?: OutboundGuard,
): Promise<number> {
  await reconcileTerminalCustomSourceScans(db, batchLimit);
  const pending = await db.query<QueuedRunRow>(
    `SELECT shr.id, shr.space_id, shr.source_connection_id, shr.handler_version_id, shr.extraction_job_id,
            ej.metadata_json->>'source_channel_id' AS source_channel_id
       FROM source_handler_runs shr
       LEFT JOIN extraction_jobs ej ON ej.id = shr.extraction_job_id
      WHERE shr.status = 'queued'
      ORDER BY shr.created_at ASC
      LIMIT $1`,
    [batchLimit],
  );

  let processed = 0;
  for (const run of pending.rows) {
    let didProcess = false;
    try {
      didProcess = await runOne(db, config, run, guard);
    } catch (error) {
      await recordRunFailure(db, run, error);
      didProcess = true;
    }
    if (didProcess) processed += 1;
  }
  return processed;
}

export async function runCustomSourceHandlerScanJob(
  db: Queryable,
  config: ServerConfig,
  jobId: string,
  spaceId: string,
  guard?: OutboundGuard,
): Promise<boolean> {
  const result = await db.query<QueuedRunRow>(
    `SELECT shr.id, shr.space_id, shr.source_connection_id, shr.handler_version_id, shr.extraction_job_id,
            ej.metadata_json->>'source_channel_id' AS source_channel_id
       FROM source_handler_runs shr
       LEFT JOIN extraction_jobs ej ON ej.id = shr.extraction_job_id
      WHERE shr.extraction_job_id = $1
        AND shr.space_id = $2
        AND shr.status = 'queued'
      LIMIT 1`,
    [jobId, spaceId],
  );
  const run = result.rows[0];
  if (!run) return false;
  return runOne(db, config, run, guard);
}

async function runOne(db: Queryable, config: ServerConfig, run: QueuedRunRow, guard?: OutboundGuard): Promise<boolean> {
  const now = new Date().toISOString();
  const claimed = await db.query(
    `UPDATE source_handler_runs
        SET status = 'running', started_at = $2
      WHERE id = $1 AND status = 'queued'`,
    [run.id, now],
  );
  if ((claimed.rowCount ?? 0) === 0) return false;

  if (run.extraction_job_id) {
    await db.query(
      `UPDATE extraction_jobs SET status = 'running', started_at = $2 WHERE id = $1 AND status = 'pending'`,
      [run.extraction_job_id, now],
    );
  }

  try {
    const connectionResult = await db.query<{
      id: string;
      space_id: string;
      owner_user_id: string;
      channel_id: string;
      endpoint_url: string | null;
    }>(
      `SELECT sc.id, sc.space_id, sc.owner_user_id, ch.id AS channel_id, ch.endpoint_url
         FROM source_connections sc
         JOIN source_channels ch ON ch.source_connection_id = sc.id AND ch.id = $3
        WHERE sc.id = $1 AND sc.space_id = $2`,
      [run.source_connection_id, run.space_id, run.source_channel_id],
    );
    const connection = connectionResult.rows[0];
    if (!connection) throw new Error(`Custom Source connection ${run.source_connection_id} not found`);

    const versionResult = await db.query<HandlerVersionRow>(
      `SELECT ${HANDLER_VERSION_COLUMNS} FROM source_handler_versions WHERE id = $1 AND space_id = $2`,
      [run.handler_version_id, run.space_id],
    );
    const version = versionResult.rows[0];
    if (!version) throw new Error(`Handler version ${run.handler_version_id} not found`);
    const policyEnvelope = version.policy_envelope_json as CustomSourcePolicyEnvelope;
    const settings = await new PgCustomSourceHandlerRepository(db, config).getRunnerSettingsForSpace(run.space_id);
    const blockReason = evaluateCustomSourceExecutionBlockReason(settings, policyEnvelope);
    const credential = blockReason ? null : await new CustomSourceCredentialService(db, config).resolveCredentialHeader(
      run.space_id,
      policyEnvelope.credential_ref,
    );

    const fetchedHtml = blockReason
      ? ""
      : await fetchCustomSourceEndpointHtml(connection.endpoint_url, settings, policyEnvelope, credential, guard);

    const handlerInput: CustomSourceHandlerInput = {
      contract_version: "custom_source.handler_input.v1",
      run: {
        mode: "scan",
        job_id: run.extraction_job_id ?? run.id,
        connection_id: connection.id,
        handler_version_id: version.id,
        started_at: now,
      },
      source: {
        name: connection.id,
        endpoint_url: connection.endpoint_url,
        config: { fetched_html: fetchedHtml },
        cursor: null,
      },
      policy: {
        allowed_network_origins: policyEnvelope.allowed_network_origins,
        capture_policy: policyEnvelope.capture_policy,
        retention_policy: policyEnvelope.retention_policy,
        credential_ref: policyEnvelope.credential_ref ?? null,
        limits: policyEnvelope.limits,
      },
    };

    const runnerResult = blockReason
      ? ({ status: "blocked", reason: blockReason } as const)
      : await executeCustomSourceHandler(settings, { version, policyEnvelope, handlerInput, credential, guard });

    if (runnerResult.status === "blocked") {
      await db.query(
        `UPDATE source_handler_runs SET status = 'blocked', failure_class = $2, completed_at = $3 WHERE id = $1`,
        [run.id, runnerResult.reason, new Date().toISOString()],
      );
      await failExtractionJob(db, run, runnerResult.reason);
      return true;
    }

    try {
      if (runnerResult.exit_code !== 0 || runnerResult.raw_output_json === null) {
        const failureClass = runnerResult.timed_out
          ? "timeout"
          : runnerResult.output_too_large
            ? "output_too_large"
            : "nonzero_exit";
        await db.query(
          `UPDATE source_handler_runs SET status = 'failed', failure_class = $2, completed_at = $3 WHERE id = $1`,
          [run.id, failureClass, new Date().toISOString()],
        );
        await failExtractionJob(db, run, failureClass);
        return true;
      }

      const materializer = new CustomSourceMaterializationService(db, config, settings);
      const result = await materializer.materialize({
        run: {
          runId: run.id,
          spaceId: run.space_id,
      sourceConnectionId: run.source_connection_id,
          handlerVersionId: run.handler_version_id,
        },
        policyEnvelope,
        sandboxFilesRoot: runnerResult.sandbox_files_root,
        rawOutputJson: JSON.parse(runnerResult.raw_output_json),
      });

      await completeExtractionJob(db, run, result);
      if (result.status === "succeeded" && result.itemsCreated > 0) {
        await emitSourcePostProcessingEvent(db, {
          spaceId: run.space_id,
          sourceChannelId: run.source_channel_id,
          sourceConnectionId: run.source_connection_id,
          newItemCount: result.itemsCreated,
        });
        await enqueueItemsForAnnotation(db, {
          spaceId: run.space_id,
          sourceChannelId: run.source_channel_id,
          sourceConnectionId: run.source_connection_id,
          newItemCount: result.itemsCreated,
        });
      }
    } finally {
      await cleanupSourceExecutionFiles(runnerResult.sandbox_files_root).catch(() => undefined);
    }
  } catch (error) {
    await db.query(
      `UPDATE source_handler_runs SET status = 'failed', failure_class = 'worker_error', completed_at = $2 WHERE id = $1`,
      [run.id, new Date().toISOString()],
    );
    await failExtractionJob(db, run, error instanceof Error ? error.message : String(error));
  } finally {
    // Always advance the schedule, even on fetch/blocked/failed runs —
    // otherwise a permanently broken source would be re-enqueued on every
    // scheduler tick.
    const completedAt = new Date().toISOString();
    await db.query(
      `UPDATE source_connections
          SET last_handler_run_id = $3,
              updated_at = $4
        WHERE id = $1 AND space_id = $2`,
      [
        run.source_connection_id,
        run.space_id,
        run.id,
        completedAt,
      ],
    );
    await updateRepairStatusAfterRun(db, run);
    await rescheduleSourceChannelScanAfterRun(db, { channelId: run.source_channel_id, completedAt });
  }
  return true;
}

async function failExtractionJob(db: Queryable, run: QueuedRunRow, errorCode: string): Promise<void> {
  if (!run.extraction_job_id) return;
  await db.query(
    `UPDATE extraction_jobs SET status = 'failed', completed_at = $2, error_code = $3 WHERE id = $1`,
    [run.extraction_job_id, new Date().toISOString(), excerptHead(errorCode, 64)],
  );
}

async function completeExtractionJob(
  db: Queryable,
  run: QueuedRunRow,
  result: { status: string; itemsCreated: number; itemsUpdated: number; errors: string[] },
): Promise<void> {
  if (!run.extraction_job_id) return;
  await db.query(
    `UPDATE extraction_jobs
        SET status = $2,
            completed_at = $3,
            items_seen = $4,
            items_created = $5,
            items_updated = $6,
            error_message = $7
      WHERE id = $1`,
    [
      run.extraction_job_id,
      result.status === "succeeded" ? "succeeded" : "failed",
      new Date().toISOString(),
      result.itemsCreated + result.itemsUpdated,
      result.itemsCreated,
      result.itemsUpdated,
      result.errors.length > 0 ? excerptHead(result.errors.join("; "), 512) : null,
    ],
  );
}

async function recordRunFailure(db: Queryable, run: QueuedRunRow, error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  await db.query(
    `UPDATE source_handler_runs SET status = 'failed', failure_class = 'worker_error', completed_at = $2 WHERE id = $1`,
    [run.id, new Date().toISOString()],
  );
  await failExtractionJob(db, run, message);
  await db.query(
    `UPDATE source_connections SET last_handler_run_id = $1 WHERE id = $2 AND space_id = $3`,
    [run.id, run.source_connection_id, run.space_id],
  );
  await updateRepairStatusAfterRun(db, run);
}

/**
 * Automatic repair trigger for repeated handler failures. Only moves
 * `ok` -> `repair_required` (never touches `repair_pending`/`disabled` — those
 * require the explicit repair/proposal flow or admin action) and clears
 * `repair_required` back to `ok` the moment a run succeeds again.
 */
const REPAIR_FAILURE_THRESHOLD = 3;

async function updateRepairStatusAfterRun(db: Queryable, run: QueuedRunRow): Promise<void> {
  const connectionResult = await db.query<{ repair_status: string }>(
    `SELECT repair_status FROM source_connections WHERE id = $1 AND space_id = $2`,
    [run.source_connection_id, run.space_id],
  );
  const repairStatus = connectionResult.rows[0]?.repair_status;
  if (!repairStatus) return;

  const runStatusResult = await db.query<{ status: string }>(
    `SELECT status FROM source_handler_runs WHERE id = $1`,
    [run.id],
  );
  const runStatus = runStatusResult.rows[0]?.status;

  if (runStatus === "succeeded") {
    if (repairStatus === "repair_required") {
      await db.query(`UPDATE source_connections SET repair_status = 'ok' WHERE id = $1 AND space_id = $2`, [
        run.source_connection_id,
        run.space_id,
      ]);
    }
    return;
  }

  if (repairStatus !== "ok") return;
  const recentRuns = await db.query<{ status: string }>(
    `SELECT status FROM source_handler_runs
      WHERE space_id = $1 AND source_connection_id = $2
      ORDER BY created_at DESC
      LIMIT $3`,
    [run.space_id, run.source_connection_id, REPAIR_FAILURE_THRESHOLD],
  );
  if (recentRuns.rows.length < REPAIR_FAILURE_THRESHOLD) return;
  const allFailing = recentRuns.rows.every((row) => row.status !== "succeeded");
  if (allFailing) {
    await db.query(`UPDATE source_connections SET repair_status = 'repair_required' WHERE id = $1 AND space_id = $2`, [
      run.source_connection_id,
      run.space_id,
    ]);
  }
}
