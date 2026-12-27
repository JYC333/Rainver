import { redactEvidenceText } from "../runs/evidenceRedaction.js";
import { backfillNoteMetadata } from "../knowledge/noteIndexBackfill.js";
import { pruneGmailReadAudit } from "../sources/gmail/gmailReadAudit.js";
import { pruneGmailMonitorMatches, pruneGmailSyncJobs } from "../sources/gmail/gmailMonitors.js";
import { pruneGmailDigestItems } from "../sources/gmail/gmailDigests.js";
import {configureWorkspaceRetention} from '../hosts/workspaceRetention.js';
import {reconcileExecutionWorkspaces} from '../hosts/workspaceReconcile.js';
import {pruneOperationRequests} from "../systemActions/operations/retention.js";
import { SpaceAssistantService } from "../agents/spaceAssistantService.js";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { startSchedulerRegistry, throwIfAnyFailed, type ScheduledTask } from "./registry.js";
import { scanDailyReportsAndEnqueue } from "../dailyReports/scheduler.js";
import { scanPhdApplicationReminders } from "../plugins/phdApplicationReminders.js";
import { scanPhdSearchSchedules } from "../plugins/phdSearchSchedule.js";
import { scanAutomationsAndFire } from "../automations/scheduler.js";
import { automaticBackupIsDue, BackupService, runScheduledBackup } from "../backups/service.js";
import { pruneSupersededCustomSourceHandlerArtifacts } from "../sources/customSources/customSourceArtifactRetention.js";
import { runDueMemoryMaintenanceJobs } from "../memory/maintenanceJobs.js";
import { withDbTransaction } from "../routeUtils/common.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import type { JobsWorkerHandle } from "../jobs/workerRuntime.js";
import type { PluginHost } from "../plugins/host/index.js";
import { buildSourceSchedulerTasks } from "./sourceTasks.js";
import { WechatRoomBridge } from "../notifications/wechatRoomBridge.js";
import { OperationalAlertService } from "../notifications/operationalAlerts.js";
import { ExecutionGraphRecoveryService } from "../execution/executionGraphRecoveryService.js";
import { ProjectResearchPipelineService } from "../projectResearch/index.js";
import { enqueueDueResearchIntegrityChecks } from "../projectResearch/integrityMonitorService.js";
import { processAllUnclaimedDomainChangeEvents } from "../knowledgePromotion/revalidationService.js";
import { HOST_USAGE_REFRESH_INTERVAL_SECONDS, refreshAllHostUsage, refreshResetClaudeUsage } from "../hosts/usageService.js";
import { admitTurnParkedRuns, releaseHeldRuns } from "../rooms/quotaGate.js";
import { summarizeIdleConversations } from "../rooms/idleSummary.js";
import { setBackgroundServicesStatusSource } from "./runtimeStatus.js";
import { AutonomyRecoveryService } from "../autonomy/recoveryService.js";
import { reconcileInformationDigestAutomations } from "../informationDigest/automationProvisioning.js";
import { RoomConversationTitleService } from "../rooms/conversationTitleService.js";
import { purgeExpiredRoomConversations } from "../rooms/conversationTrash.js";
import { reopenQuestionForgetting } from "../reader/questionRun.js";
import { fileMaintenanceTasks } from "../files/index.js";
import { readInstanceOperationsPolicy } from "../settings/index.js";
import { DeploymentService } from "../deployment/service.js";
import { ConversationInputService } from "../sessions/conversationInputService.js";
import { PgProjectFileDraftRepository } from "../projectFolders/draftRepository.js";
import { sharedServerOpenCodeProvisioner } from "../hosts/serverOpenCodeProvisioner.js";
import { RegistrationService } from "../auth/registration.js";
import { refreshBuiltinMergeLocations } from "../hosts/taskMerges.js";

export interface BackgroundServicesHandle {
  worker: JobsWorkerHandle | null;
  scheduler: { stop(): Promise<void> };
}

export function startBackgroundServices(
  config: ServerConfig,
  worker: JobsWorkerHandle | null,
  log?: {
    info(message: string): void;
    warn(message: string): void;
    error(message: string): void;
  },
  pluginHost?: PluginHost,
): BackgroundServicesHandle {
  const tasks: ScheduledTask[] = [
    // Plugin-contributed scheduler tasks (fan out to enabled users internally).
    ...(pluginHost?.getSchedulerTasks() ?? []),
    { name: "note_metadata_backfill", intervalSeconds: 15, runOnStart: true, run: async () => {
      if (config.databaseUrl) await backfillNoteMetadata(getDbPool(config.databaseUrl));
    } },
    {name:"operation_request_retention",intervalSeconds:3600,run:async()=>{
      if(!config.databaseUrl)return;
      const result=await pruneOperationRequests(getDbPool(config.databaseUrl));
      if(result.inconsistent)throw new Error('Operation approval request state requires investigation');
    }},
    {
      name: "migration_artifact_retention",
      intervalSeconds: 3600,
      runOnStart: false,
      run: async () => {
        const policy = await readInstanceOperationsPolicy(config);
        const deleted = await new BackupService(config, policy).pruneMigrationArtifacts((message) => log?.warn(`[scheduler] ${message}`));
        if (deleted.length) log?.info(`[scheduler] migration_artifact_retention pruned ${deleted.length} item(s)`);
      },
    },
    {
      // Once at boot: a seed change must reach every Assistant that already
      // exists, not only the ones a Room is next created for. Daily after
      // that is a cheap backstop; the work is idempotent.
      name: "managed_assistant_seed_reconcile",
      intervalSeconds: 86_400,
      runOnStart: true,
      run: async () => {
        if (!config.databaseUrl) return;
        await SpaceAssistantService.reconcileSeedFollowersForAllSpaces(getDbPool(config.databaseUrl), config, log);
      },
    },
    {
      // A deployer that dies mid-update leaves a `running` job nothing will
      // ever finish. Do not leave that job active. The single-active invariant
      // would block every later update until someone edited the row by hand.
      name: "deployment_lost_deployer_sweep",
      intervalSeconds: 300,
      runOnStart: false,
      run: async () => {
        if (!config.databaseUrl) return;
        const failed = await new DeploymentService(getDbPool(config.databaseUrl)).sweepLostJobs();
        if (failed > 0) log?.warn(`[deployment] failed ${failed} job(s) whose deployer stopped reporting`);
      },
    },
    {
      name: "conversation_input_media_retention",
      intervalSeconds: 900,
      runOnStart: false,
      run: async () => {
        if (!config.databaseUrl) return;
        const removed = await new ConversationInputService(
          getDbPool(config.databaseUrl),
          config,
        ).cleanupExpiredMedia();
        if (removed > 0) log?.info(`[scheduler] conversation input media pruned ${removed} row(s)`);
      },
    },
    {
      name: "conversation_input_resource_blob_retention",
      intervalSeconds: 900,
      runOnStart: false,
      run: async () => {
        if (!config.databaseUrl) return;
        const removed = await new ConversationInputService(
          getDbPool(config.databaseUrl),
          config,
        ).cleanupUnreferencedResourceBlobs();
        if (removed > 0) log?.info(`[scheduler] conversation input resource blobs pruned ${removed} row(s)`);
      },
    },
  ];

  if (config.databaseUrl) {
    let workspaceCursor:string|undefined;
    configureWorkspaceRetention(config);
    tasks.push({name:'execution_workspace_reconcile',intervalSeconds:60,runOnStart:true,awaitRunOnStart:false,run:async()=>{
      const result=await reconcileExecutionWorkspaces(getDbPool(config.databaseUrl!),config.workspaceRoot,{after:workspaceCursor});
      workspaceCursor=result.next;
      if(result.proofProbeError) {
        const detail = (redactEvidenceText(result.proofProbeError.message) ?? "").slice(0, 512);
        throw new Error(`Workspace proof candidate scan failed (${result.failures.length} owner failures): ${detail}`,
          { cause: result.proofProbeError });
      }
      if(result.failures.length)throw new Error(`Workspace reconciliation failed for ${result.failures.length} owner(s)`);
    }});
    tasks.push({
      name: "auth_registration_intent_reconciliation",
      intervalSeconds: 300,
      runOnStart: true,
      awaitRunOnStart: false,
      run: async () => {
        const expired = await new RegistrationService(getDbPool(config.databaseUrl!), config).reapStale();
        if (expired > 0) log?.info(`[scheduler] expired ${expired} stale registration intent(s)`);
      },
    });
    // The same instance the admin retry route wakes: a claim is heartbeated
    // only by the instance that took it.
    const serverOpenCodeProvisioner = sharedServerOpenCodeProvisioner(
      getDbPool(config.databaseUrl),
      { log, config },
    );
    tasks.push({
      name: "server_opencode_provisioning",
      intervalSeconds: 15,
      runOnStart: true,
      awaitRunOnStart: false,
      run: async () => serverOpenCodeProvisioner.reconcile(),
    });

    // A built-in host Location has no heartbeat: its merges waiting on the
    // checkout, or stopped on something the person may fix, are woken when
    // the server sees its git state change (`hosts/taskMerges.ts`).
    tasks.push({
      name: "builtin_task_merge_refresh",
      intervalSeconds: 120,
      runOnStart: false,
      run: async () => {
        await refreshBuiltinMergeLocations(getDbPool(config.databaseUrl!), config.workspaceRoot);
      },
    });

    tasks.push({
      // Room conversations past the recycle bin's 30-day window, a bounded
      // batch per pass (`rooms/conversationTrash.ts`).
      name: "room_conversation_trash_purge",
      intervalSeconds: 3600,
      runOnStart: false,
      run: async () => {
        const result = await purgeExpiredRoomConversations(getDbPool(config.databaseUrl!), {
          onFailure: (sessionId, error) => log?.warn(`[scheduler] room conversation purge failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`),
        });
        if (result.removed + result.tombstoned > 0) {
          log?.info(`[scheduler] room conversation trash purged ${result.removed} conversation(s), kept ${result.tombstoned} tombstone(s) for Project records`);
        }
      },
    });

    // Uploads past their time, the files' recycle bin, objects nothing needs
    // and the integrity check (`files/maintenance.ts`).
    tasks.push({
      name: "reader_question_forget_reopen",
      intervalSeconds: 60,
      runOnStart: true,
      awaitRunOnStart: false,
      run: async () => {
        const reopened = await reopenQuestionForgetting(getDbPool(config.databaseUrl!));
        if (reopened) log?.warn(`[scheduler] reader_question_forget_reopen opened ${reopened} job(s) again that had not forgotten their question`);
      },
    });
    tasks.push(...fileMaintenanceTasks(config, getDbPool(config.databaseUrl), log));

    tasks.push({
      name: "project_file_draft_retention",
      intervalSeconds: 900,
      runOnStart: false,
      run: async () => {
        const removed = await new PgProjectFileDraftRepository(getDbPool(config.databaseUrl!)).deleteExpired();
        if (removed > 0) log?.info(`[scheduler] project file drafts pruned ${removed} row(s)`);
      },
    });

    tasks.push({
      // ADR 0040: a work failure open a day reaches its Project's lead even when nothing tried again since.
      name: "work_failure_escalation",
      intervalSeconds: 900,
      runOnStart: false,
      run: async () => {
        const { escalatePersistentWorkFailures } = await import("../access/workRuns.js");
        const { projectRuleWorkSubject } = await import("../sources/gmail/gmailProjectRuleAuthority.js");
        const escalated = await escalatePersistentWorkFailures(getDbPool(config.databaseUrl!), 50, projectRuleWorkSubject);
        if (escalated > 0) log?.info(`[scheduler] work failures escalated ${escalated}`);
      },
    });

    tasks.push({
      // Work documents nobody wrote to lately: kept-back records judged again, navigation and syntheses brought up to date (`projectWorkDocs/upkeep.ts`).
      name: "project_work_docs_upkeep",
      intervalSeconds: 120,
      runOnStart: false,
      run: async () => { await (await import("../projectWorkDocs/upkeep.js")).runWorkDocsUpkeep(getDbPool(config.databaseUrl!)); },
    });

    tasks.push({
      name: "information_digest_automation_provisioning",
      intervalSeconds: 3600,
      runOnStart: true,
      awaitRunOnStart: false,
      run: async () => {
        const created = await reconcileInformationDigestAutomations(getDbPool(config.databaseUrl!));
        if (created > 0) log?.info(`[scheduler] information digest provisioned ${created} automation(s)`);
      },
    });

    tasks.push({
      name: "autonomous_review_timeout_recovery",
      intervalSeconds: 300,
      runOnStart: true,
      awaitRunOnStart: false,
      run: async () => {
        const result = await new AutonomyRecoveryService(
          getDbPool(config.databaseUrl!),
        ).cancelStaleWaitingForReview({ maxAgeSeconds: 3_600 });
        if (result.cancelled > 0) {
          log?.warn(`[scheduler] autonomous review timeout cancelled ${result.cancelled} Run(s)`);
        }
      },
    });

    // One instance for the scheduler's lifetime: it carries the scan cursor
    // from one tick to the next.
    const executionGraphRecovery = new ExecutionGraphRecoveryService(
      getDbPool(config.databaseUrl!),
      config,
      OperationalAlertService.fromConfig(config),
      log,
    );
    tasks.push({
      name: "execution_graph_recovery",
      intervalSeconds: 60,
      runOnStart: true,
      awaitRunOnStart: false,
      run: async () => {
        const result = await executionGraphRecovery.reconcileActive();
        if (result.plans + result.workflows > 0 || result.failures > 0) {
          log?.info(`[scheduler] execution graph recovery plans=${result.plans} workflows=${result.workflows} failures=${result.failures}`);
        }
      },
    });

    tasks.push({
      name: "project_research_execution_nudger",
      intervalSeconds: Math.max(5, Math.min(15, config.sourceExtractionSchedulerIntervalSeconds)),
      runOnStart: true,
      run: async () => {
        await reconcileProjectResearch(getDbPool(config.databaseUrl!), config);
      },
    });

    tasks.push({
      name: "project_research_integrity_scheduler",
      intervalSeconds: 3600,
      runOnStart: false,
      run: async () => {
        const enqueued = await enqueueDueResearchIntegrityChecks(getDbPool(config.databaseUrl!));
        if (enqueued > 0) log?.info(`[scheduler] project research integrity enqueued ${enqueued} job(s)`);
      },
    });

    tasks.push({
      name: "knowledge_promotion_revalidation",
      intervalSeconds: 30,
      runOnStart: true,
      run: async () => {
        const { processed, failed } = await processAllUnclaimedDomainChangeEvents(getDbPool(config.databaseUrl!));
        if (processed > 0) log?.info(`[scheduler] knowledge promotion revalidation processed ${processed} domain change event(s)`);
        // Failed events stay unprocessed and retry; failing the task raises the
        // deduplicated scheduler alert instead of retrying out of sight.
        if (failed > 0) throw new Error(`knowledge promotion revalidation: ${failed} domain change event(s) failed and will retry (see domain_change_outbox.last_error)`);
      },
    });

    tasks.push({
      name: "room_conversation_title_reconciliation",
      intervalSeconds: 60,
      runOnStart: true,
      awaitRunOnStart: false,
      run: async () => {
        const renamed = await new RoomConversationTitleService(
          config,
          getDbPool(config.databaseUrl!),
        ).reconcilePending();
        if (renamed > 0) log?.info(`[scheduler] room conversation titles queued=${renamed}`);
      },
    });

  }

  if (config.dailyReportSchedulerEnabled && worker) {
    tasks.push({
      name: "daily_report_scheduler",
      intervalSeconds: config.dailyReportSchedulerIntervalSeconds,
      run: async () => {
        const enqueued = await scanDailyReportsAndEnqueue(config);
        if (enqueued > 0) log?.info(`[scheduler] daily_report enqueued ${enqueued} job(s)`);
      },
      runOnStart: true,
    });
  }

  if (config.automationSchedulerEnabled && worker) {
    tasks.push({
      name: "phd_opportunity_search",
      intervalSeconds: config.automationSchedulerIntervalSeconds,
      runOnStart: true,
      awaitRunOnStart: false,
      run: () => scanPhdSearchSchedules(config),
    }, {
      name: "phd_application_reminders",
      intervalSeconds: 600,
      runOnStart: false,
      run: () => scanPhdApplicationReminders(config),
    });
  }

  if (config.automationSchedulerEnabled) {
    tasks.push({
      name: "automation_scheduler",
      intervalSeconds: config.automationSchedulerIntervalSeconds,
      run: async () => {
        const fired = await scanAutomationsAndFire(config);
        if (fired > 0) log?.info(`[scheduler] automation fired ${fired} automation(s)`);
      },
      runOnStart: true,
    });
  }

  if (config.databaseUrl) {
    tasks.push({
      name: "content_access_log_retention",
      intervalSeconds: config.contentAccessLogPruneIntervalSeconds,
      run: async () => {
        const settings = await readInstanceOperationsPolicy(config);
        if (!settings.content_access_log_retention_enabled) return;
        const deleted = await pruneContentAccessLogs(config, settings.content_access_log_retention_days);
        if (deleted > 0) log?.info(`[scheduler] content_access_log pruned ${deleted} row(s)`);
      },
      runOnStart: false,
    });
  }

  if (config.memoryMaintenanceSchedulerEnabled && config.databaseUrl) {
    tasks.push({
      name: "memory_maintenance_scheduler",
      intervalSeconds: config.memoryMaintenanceSchedulerIntervalSeconds,
      run: async () => {
        const processed = await withDbTransaction(getDbPool(config.databaseUrl!), (client) =>
          runDueMemoryMaintenanceJobs(client, config.memoryMaintenanceSchedulerBatchLimit));
        if (processed > 0) log?.info(`[scheduler] memory_maintenance advanced ${processed} job(s)`);
      },
      runOnStart: false,
    });
  }

  tasks.push(...buildSourceSchedulerTasks(config, { queue: worker?.queue ?? null, log }));

  if (config.customSourceArtifactRetentionEnabled && config.databaseUrl) {
    tasks.push({
      name: "custom_source_artifact_retention",
      intervalSeconds: config.customSourceArtifactRetentionIntervalSeconds,
      run: async () => {
        const completed = await pruneSupersededCustomSourceHandlerArtifacts(
          getDbPool(config.databaseUrl!), config, undefined, undefined,
          (count) => log?.warn(
            `[scheduler] custom_source_artifact_retention finalized ${count} cleanup(s) without unlinking a file (absent, referenced, or file identity could not be verified)`,
          ),
        );
        if (completed > 0) log?.info(`[scheduler] custom_source_artifact_retention completed ${completed} cleanup(s)`);
      },
      runOnStart: false,
    });
  }

  if (config.databaseUrl) {
    // Subscription quota is readable only on the host that holds the login, so
    // this asks each online host about each copy someone has logged into and
    // caches the numbers, every 15 minutes, skipping a copy read in the last
    // half of that. Conversations and
    // cards read the cache, so one login is asked once per pass however many
    // conversations use it. The Room admission gate's own freshness probe
    // (`rooms/subscriptionLogins.ts`) is separate and unchanged.
    tasks.push({
      name: "host_usage_quota_refresh",
      intervalSeconds: HOST_USAGE_REFRESH_INTERVAL_SECONDS,
      runOnStart: false,
      run: async () => {
        const probed = await refreshAllHostUsage(getDbPool(config.databaseUrl!));
        if (probed > 0) log?.info(`[scheduler] host_usage_quota_refresh probed ${probed} copy(ies)`);
      },
    });
    // Cover recent boundaries after a restart, but leave old failures to the sweep.
    const lookback = HOST_USAGE_REFRESH_INTERVAL_SECONDS * 1000;
    let checkedThrough = Date.now() - lookback;
    tasks.push({
      name: "host_claude_quota_reset",
      intervalSeconds: 60,
      runOnStart: false,
      run: async () => {
        const now = Date.now();
        const since = Math.max(checkedThrough, now - lookback);
        checkedThrough = now;
        await refreshResetClaudeUsage(getDbPool(config.databaseUrl!), since, now);
      },
    });
    // Agent-triggered Room turns held at a subscription's reserve line start
    // when its window resets (`modules/rooms.md`, "Subscription quota gate").
    tasks.push({
      name: "subscription_quota_hold_release",
      intervalSeconds: 60,
      runOnStart: false,
      run: async () => {
        const onError = (runId: string, error: unknown) =>
          log?.warn(`[scheduler] subscription_quota_hold_release could not decide run ${runId}: ${error instanceof Error ? error.message : String(error)}`);
        const released = await releaseHeldRuns(getDbPool(config.databaseUrl!), { onError })
          + await admitTurnParkedRuns(getDbPool(config.databaseUrl!), null, onError);
        if (released > 0) log?.info(`[scheduler] subscription_quota_hold_release admitted ${released} run(s)`);
      },
    });
    // A long idle conversation is summarized before its prompt cache expires,
    // where its owner turned that on (`modules/rooms.md`, "Idle summary").
    tasks.push({
      name: "conversation_idle_summary",
      intervalSeconds: 60,
      runOnStart: false,
      run: async () => {
        const written = await summarizeIdleConversations(getDbPool(config.databaseUrl!), config, { onError: (sessionId, error) =>
          log?.warn(`[scheduler] conversation_idle_summary could not summarize conversation ${sessionId}: ${error instanceof Error ? error.message : String(error)}`) });
        if (written > 0) log?.info(`[scheduler] conversation_idle_summary asked for ${written} summary(ies)`);
      },
    });
  }

  if (config.databaseUrl) {
    const bridge = new WechatRoomBridge(getDbPool(config.databaseUrl), config);
    tasks.push(
      { name: "wechat_room_receive", intervalSeconds: 2, run: () => bridge.receiveDue() },
      { name: "wechat_room_reply", intervalSeconds: 3, run: () => bridge.deliverPending() },
    );
  }

  if (config.backupEnabled) {
    let firstBackupTick = true;
    tasks.push({
      name: "backup_scheduler",
      // Policy is DB-backed and may change without a restart. A small fixed
      // reconciler cadence checks whether the configured interval is due.
      intervalSeconds: 300,
      // A dump legitimately runs far longer than the default reporting
      // deadline. Do not use that deadline here. A normal backup would be
      // reported as a stall.
      timeoutSeconds: 3600,
      run: async () => {
        const settings = await readInstanceOperationsPolicy(config);
        const isFirstTick = firstBackupTick;
        firstBackupTick = false;
        if (isFirstTick && !settings.backup_on_startup) return;
        const service = new BackupService(config, settings);
        if (!isFirstTick && !automaticBackupIsDue(
          await service.listBackups(),
          settings.backup_interval_hours,
        )) return;
        await runScheduledBackup(config, settings, log);
        log?.info("[scheduler] backup_scheduler completed tick");
      },
      // Always reconcile once at boot; the DB-backed setting decides whether
      // that first pass creates an archive.
      runOnStart: true,
      awaitRunOnStart: false,
    });
  }

  const operationalAlerts = OperationalAlertService.fromConfig(config);
  // The alert names the task, the kind of failure and the log reference; the
  // exception text stays in the server log, which only the instance operator
  // reads. An alert reaches every Space owner.
  const scheduler = startSchedulerRegistry(tasks, log, async (failure) => {
    if (!operationalAlerts) return;
    await operationalAlerts.emitInstance({
      kind: "scheduler_task_failed",
      title: `Scheduler task failed: ${failure.task_name}`,
      message: failure.kind === "timeout"
        ? `Scheduler task ${failure.task_name} did not complete within its time limit (log reference ${failure.reference}).`
        : `Scheduler task ${failure.task_name} failed (log reference ${failure.reference}).`,
      dedupeKey: `scheduler_task_failed:${failure.task_name}`,
      payload: { task_name: failure.task_name, error_kind: failure.kind, error_reference: failure.reference },
    });
  });

  setBackgroundServicesStatusSource({
    schedulerStatuses: (now) => scheduler.statuses(now),
    workerId: () => worker?.worker_id ?? null,
    queueDepth: async () => config.databaseUrl ? PgJobQueueRepository.fromConfig(config).countQueueDepth() : null,
  });

  return { worker, scheduler };
}

/**
 * Where the next bounded research compensation pass resumes. A run that keeps
 * failing rolls back its own mark and stays unreconciled, so a pass always
 * starting from the oldest row would retry the same full batch of failures
 * forever. Passes instead walk the backlog round-robin from this key, wrapping
 * to the oldest; it is process-local, so a restart begins again at the oldest.
 */
let researchReconcileCursor: { at: string; id: string } | null = null;

export async function reconcileProjectResearch(db: ReturnType<typeof getDbPool>, config: ServerConfig, limit = 100): Promise<void> {
  const orchestrator = new ProjectResearchPipelineService(db, config);
  const page = (after: { at: string; id: string } | null, size: number) => db.query<{ id: string; space_id: string; at: string }>(
    `SELECT id, space_id, COALESCE(completed_at, created_at)::text AS at
       FROM source_post_processing_runs
      WHERE status='succeeded'
        AND project_id IS NOT NULL
        AND research_reconciled_at IS NULL
        AND jsonb_typeof(input_item_ids_json)='array'
        AND jsonb_array_length(input_item_ids_json)>0
        AND ($1::timestamptz IS NULL OR (COALESCE(completed_at, created_at), id) > ($1::timestamptz, $2::varchar))
      ORDER BY COALESCE(completed_at, created_at) ASC, id ASC
      LIMIT $3`,
    [after?.at ?? null, after?.id ?? null, size],
  );
  const rows = (await page(researchReconcileCursor, limit)).rows;
  if (researchReconcileCursor && rows.length < limit) {
    const seen = new Set(rows.map((row) => row.id));
    rows.push(...(await page(null, limit - rows.length)).rows.filter((row) => !seen.has(row.id)));
  }
  const last = rows.at(-1);
  researchReconcileCursor = last ? { at: last.at, id: last.id } : null;
  // One run or Space that keeps failing must not stop the rest of the
  // Instance; the pass still fails so the scheduler reports it.
  const failures: unknown[] = [];
  for (const run of rows) {
    try {
      await orchestrator.reconcilePostProcessingRun(run.space_id, run.id);
    } catch (error) {
      failures.push(error);
    }
  }

  const spaces = await db.query<{ space_id: string }>(
    `SELECT DISTINCT space_id
       FROM project_operations
      WHERE kind='research' AND status IN ('active','waiting_review')
      UNION
     SELECT workflow.space_id
       FROM project_research_workflows workflow
       JOIN projects project ON project.id=workflow.project_id AND project.space_id=workflow.space_id
      WHERE workflow.status='active' AND project.status='active'
        AND jsonb_path_exists(workflow.state_json, '$.pending_incremental_source_item_ids[*] ? (@.type() == "string")')
      ORDER BY space_id`,
  );
  for (const row of spaces.rows) {
    try {
      await orchestrator.reconcileAll(row.space_id);
    } catch (error) {
      failures.push(error);
    }
  }
  throwIfAnyFailed(failures, "Project Research reconciliation");
}

export async function pruneContentAccessLogs(
  config: ServerConfig,
  retentionDays = config.contentAccessLogRetentionDays,
): Promise<number> {
  if (!config.databaseUrl) return 0;
  const db = getDbPool(config.databaseUrl);
  const cutoff = new Date(
    Date.now() - retentionDays * 24 * 60 * 60 * 1000,
  ).toISOString();
  const result = await db.query(
    `DELETE FROM content_access_logs WHERE accessed_at < $1`,
    [cutoff],
  );
  // The Gmail owner-read audit follows the same retention setting (.agent/modules/sources.md, "Personal Gmail connections").
  const gmail = await pruneGmailReadAudit(db, cutoff);
  // The monitor dedup ledger keeps its own fixed window (ids only), longer than any sync overlap.
  const matches = await pruneGmailMonitorMatches(db);
  // Rule-digest dedupe rows refer to those matches and keep the same window.
  const digestItems = await pruneGmailDigestItems(db);
  const syncJobs = await pruneGmailSyncJobs(db);
  return (result.rowCount ?? 0) + gmail + matches + digestItems + syncJobs;
}

// Re-export for tests that need queue without full worker.
export { PgJobQueueRepository };
