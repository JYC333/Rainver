import {enqueueDueSourceGoals} from '../sources/goals/worker.js';
import { enqueueDueMonitoring } from '../sources/monitoring/heartbeat.js';
import { enqueueDueGmailMailboxSyncs } from '../sources/gmail/gmailMonitors.js';
import { checkGmailMonitoringHealth } from '../sources/gmail/gmailMonitoringAlerts.js';
import { runGmailDigestHeartbeat } from './gmailDigestHeartbeat.js';
import { startDueApplicationCatchUps } from "../sources/gmail/gmailApplicationCatchUpWorker.js";
/**
 * Source-domain scheduled tasks.
 *
 * Each source-side step is its own scheduled task, with its own failure
 * isolation, its own `scheduler_task_failed` dedupe key, and its own liveness
 * record. Do not run every source-side step in one task with no per-step
 * guard: a throw in one domain then skips every domain after it for that pass.
 *
 * Steps within one task remain sequential on purpose: they are one domain's
 * pipeline, where reclaim-then-enqueue-then-run is the intended order.
 */

import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { throwIfAnyFailed, type ScheduledTask } from "./registry.js";
import type { PgJobQueueRepository } from "../jobs/repository.js";
import { linkArrivingSql } from "../files/index.js";
import { ORDINARY_EXTRACTION_JOB_SQL } from "../sources/extractionJobScope.js";
import { LINK_INGEST_KEY, placeRetryWaitsSql } from "../sources/linkDownload.js";
import { SOURCE_EXTRACTION_LOCK_PREFIX, SourceExtractionWorker } from "../sources/extractionWorker.js";
import { SourceDispatchBusyError } from "../sources/sourceDispatchExecution.js";
import { enqueueDueSourcePostProcessingRules } from "../sources/postProcessing/scheduler.js";
import { enqueuePendingSourceAnnotationWork } from "../sourceAnnotation/scheduler.js";
import { reclaimStuckCustomSourceHandlerRuns } from "../sources/customSources/customSourceScanSchedule.js";
import { runPendingCustomSourceHandlerRuns } from "../sources/customSources/customSourceScanWorker.js";
import {
  reclaimStuckSourceRecipeScans,
  runPendingSourceRecipeScans,
} from "../sources/sourceRecipes/recipeScanWorker.js";
import { SourceBackfillExecutionService } from "../sources/sourceBackfillExecutionService.js";

interface SourceTaskLogger {
  info(message: string): void;
  warn(message: string): void;
}

export function buildSourceSchedulerTasks(
  config: ServerConfig,
  options: { queue?: PgJobQueueRepository | null; log?: SourceTaskLogger } = {},
): ScheduledTask[] {
  if (!config.sourceExtractionSchedulerEnabled || !config.databaseUrl) return [];
  const log = options.log;
  const intervalSeconds = config.sourceExtractionSchedulerIntervalSeconds;
  const db = () => getDbPool(config.databaseUrl!);

  const tasks: ScheduledTask[] = [
    // The one collection scheduler of Sources: Following topics and channel topics (a Channel collected on its own
    // rule), whose due scans the connector workers below run. It also migrates retired per-Channel scan schedules.
    {name:"source_goal_scheduler",intervalSeconds,runOnStart:true,run:async()=>{await enqueueDueSourceGoals(db(),config);}},
    // Gmail application updates with a daily catch-up check (ADR 0034 §1a): each due slot starts one dated scan and asks for a sync.
    {name:"gmail_application_catch_up_scheduler",intervalSeconds,runOnStart:true,run:async()=>{if(config.gmailOAuth)await startDueApplicationCatchUps(db());}},
    // Gmail monitors: due cursors (schedule elapsed or a push/follow-up pending) get one sync Job each.
    {name:"gmail_mailbox_sync_scheduler",intervalSeconds,runOnStart:true,run:async()=>{if(config.gmailOAuth)await enqueueDueGmailMailboxSyncs(db());}},
    // Gmail digests (ADR 0033 phase B): each due digest starts one owner-only delivery turn in its private conversation.
    {name:"gmail_digest_scheduler",intervalSeconds,runOnStart:true,run:async()=>{if(config.gmailOAuth)await runGmailDigestHeartbeat(db(),config);}},
    // Gmail monitoring health: tells a mailbox owner once when checks, pushes or application updates really stopped, and when they work again.
    {name:"gmail_monitoring_health_scheduler",intervalSeconds,runOnStart:true,run:async()=>{if(config.gmailOAuth)await checkGmailMonitoringHealth(db(),config);}},
    {
      name: "project_information_monitoring_scheduler",
      intervalSeconds,
      runOnStart: true,
      run: async () => { await enqueueDueMonitoring(db(), config); },
    },
    {
      name: "source_extraction_scheduler",
      intervalSeconds,
      runOnStart: true,
      run: async () => {
        const processed = await processPendingSourceJobs(config, log);
        if (processed > 0) log?.info(`[scheduler] source processed ${processed} extraction job(s)`);
      },
    },
    {
      name: "source_backfill_reconciler",
      intervalSeconds,
      runOnStart: true,
      run: async () => {
        await reconcileSourceBackfills(db());
      },
    },
    {
      name: "custom_source_handler_scheduler",
      intervalSeconds,
      runOnStart: true,
      run: async () => {
        const pool = db();
        const reclaimed = await reclaimStuckCustomSourceHandlerRuns(pool);
        if (reclaimed > 0) log?.warn(`[scheduler] custom source reclaimed ${reclaimed} stuck run(s)`);
        const processed = await runPendingCustomSourceHandlerRuns(pool, config);
        if (processed > 0) log?.info(`[scheduler] custom source processed ${processed} handler run(s)`);
      },
    },
    {
      name: "source_recipe_scan_scheduler",
      intervalSeconds,
      runOnStart: true,
      run: async () => {
        const pool = db();
        const reclaimed = await reclaimStuckSourceRecipeScans(pool);
        if (reclaimed > 0) log?.warn(`[scheduler] source recipe reclaimed ${reclaimed} stuck scan(s)`);
        const processed = await runPendingSourceRecipeScans(pool, config);
        if (processed > 0) log?.info(`[scheduler] source recipe processed ${processed} scan job(s)`);
      },
    },
  ];

  const queue = options.queue;
  if (queue) {
    tasks.push({
      name: "source_post_processing_scheduler",
      intervalSeconds,
      runOnStart: true,
      run: async () => {
        const enqueued = await enqueueDueSourcePostProcessingRules(config);
        if (enqueued > 0) {
          log?.info(`[scheduler] source enqueued ${enqueued} post-processing job(s)`);
        }
      },
    });
    tasks.push({
      name: "source_annotation_sweep",
      intervalSeconds,
      runOnStart: true,
      run: async () => {
        const enqueued = await enqueuePendingSourceAnnotationWork(config, queue);
        if (enqueued > 0) {
          log?.info(`[scheduler] source annotation swept ${enqueued} space(s)`);
        }
      },
    });
  }

  return tasks;
}

export async function reconcileSourceBackfills(db: ReturnType<typeof getDbPool>): Promise<void> {
  const plans = await db.query<{ id: string; space_id: string }>(
    `SELECT id,space_id FROM source_backfill_plans
      WHERE status IN ('approved','running')
         OR (status='paused' AND next_eligible_at<=now())
      ORDER BY updated_at LIMIT 25`,
  );
  const failures: unknown[] = [];
  for (const plan of plans.rows) {
    try {
      await db.query(
        `UPDATE source_backfill_plans SET status='approved',next_eligible_at=NULL,updated_at=now()
          WHERE id=$1 AND space_id=$2 AND status='paused' AND next_eligible_at<=now()`,
        [plan.id, plan.space_id],
      );
      await new SourceBackfillExecutionService(db).reconcile(plan.space_id, plan.id);
    } catch (error) {
      failures.push(error);
      // A failed reconcile rolls back its own `updated_at` bump, which would
      // keep the plan first in line on every pass; move it to the back so the
      // other plans keep being reconciled.
      await db.query(
        `UPDATE source_backfill_plans SET updated_at=now() WHERE id=$1 AND space_id=$2`,
        [plan.id, plan.space_id],
      ).catch((bumpError: unknown) => failures.push(bumpError));
    }
  }
  throwIfAnyFailed(failures, "Source backfill reconciliation");
}

async function processPendingSourceJobs(
  config: ServerConfig,
  log?: Pick<SourceTaskLogger, "warn">,
): Promise<number> {
  if (!config.databaseUrl) return 0;
  const db = getDbPool(config.databaseUrl);
  const worker = new SourceExtractionWorker(db, config);
  // Skip keys currently held before applying the batch limit. This is a
  // scheduling hint only: runPendingJob independently claims each candidate.
  const pending = await db.query<{ id: string; space_id: string }>(
    `WITH held_extractions AS MATERIALIZED (
       SELECT (classid::bigint << 32) | objid::bigint AS lock_key
         FROM pg_locks
        WHERE locktype = 'advisory' AND objsubid = 1 AND granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
     )
     SELECT id, space_id
       FROM extraction_jobs
      WHERE status IN ('pending', 'running')
        AND ${ORDINARY_EXTRACTION_JOB_SQL}
        AND metadata_json->>'monitoring_operation_id' IS NULL
        AND NOT ${linkArrivingSql(`extraction_jobs.metadata_json->>'${LINK_INGEST_KEY}'`)}
        AND NOT ${placeRetryWaitsSql("extraction_jobs.metadata_json")}
        AND NOT EXISTS (
          SELECT 1 FROM held_extractions
           WHERE lock_key = hashtextextended($1::text || extraction_jobs.space_id || ':' || extraction_jobs.id, 0)
        )
      ORDER BY created_at ASC, id ASC
      LIMIT 10`,
    [SOURCE_EXTRACTION_LOCK_PREFIX],
  );
  let count = 0;
  for (const row of pending.rows) {
    try {
      // One unprocessable job must not abandon the rest of the batch.
      await worker.runPendingJob(row.id, row.space_id);
      count += 1;
    } catch (err) {
      if (err instanceof SourceDispatchBusyError) continue;
      log?.warn(
        `[source-extraction] job ${row.id} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return count;
}
