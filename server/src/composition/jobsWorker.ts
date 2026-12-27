import { PgJobQueueRepository } from "../modules/jobs/repository.js";
import { settleRunBehindJob } from "../modules/runs/jobSettlement.js";
import {REGRESSION_JOB} from '../modules/hosts/workspaceRegression.js';
import { DEVELOPMENT_VERIFICATION_JOB } from "@rainver/protocol";
import { FILE_COPY_JOB, FILE_COVER_JOB, FILE_COVER_LANES, FILE_IMPORT_JOB, LINK_DOWNLOAD_JOB, LINK_DOWNLOAD_LANES } from "../modules/files/index.js";
import { PREVERIFICATION_JOB } from "../modules/projectFolders/workspacePreverification.js";
import { recoverCodePatchDecisions } from '../modules/projectFolders/codePatchDecision.js';
import { recoverBundleDecisionJobs } from '../modules/evolution/bundleDecisionJob.js';
import { RunRecoveryService } from "../modules/runs/recovery.js";
import { settleAbandonedQuestionRefineTurns } from "../modules/projectResearch/questionRefineService.js";
import { getDbPool } from "../db/pool.js";
import { settleOrphanedRunLiveInputs } from "../modules/runs/liveInputService.js";
import { retryPendingArchivesForConnectedHosts } from "../modules/hosts/managedWorkspaceArchiveRecovery.js";
import type { ServerConfig } from "../config.js";
import { startJobsWorker as startWorker, type JobsWorkerHandle, type JobsWorkerLogger } from "../modules/jobs/workerRuntime.js";
import type { PluginHost } from "../modules/plugins/host/index.js";
import { assembleJobHandlerRegistry } from "./jobHandlers.js";
import { composeServerRuntime } from "./runtime.js";

export function buildJobHandlerRegistry(config: ServerConfig, pluginHost?: PluginHost) {
  composeServerRuntime(config);
  return assembleJobHandlerRegistry(config, pluginHost);
}

/** Standalone entry as well as the worker used by the full server. */
export function startJobsWorker(config: ServerConfig, log?: JobsWorkerLogger, pluginHost?: PluginHost): JobsWorkerHandle | null {
  if (!config.databaseUrl) return null;
  const registry = buildJobHandlerRegistry(config, pluginHost);
  const lifecycle = new RunRecoveryService(config);
  const pool = getDbPool(config.databaseUrl);
  const claimableJobTypes = registry.registeredJobTypes();
  const concurrency = config.jobsWorkerConcurrency;
  const ownLanes = new Set<string>([DEVELOPMENT_VERIFICATION_JOB, PREVERIFICATION_JOB, REGRESSION_JOB, LINK_DOWNLOAD_JOB, FILE_COPY_JOB, FILE_IMPORT_JOB, FILE_COVER_JOB]);
  const ordinaryTypes = claimableJobTypes.filter(type => !ownLanes.has(type));
  const laneJobTypes = Array.from({ length: concurrency }, () => ordinaryTypes);
  // An active Agent Run occupies an ordinary lane while it polls its check.
  // Give verification one lane even when every ordinary lane is occupied.
  laneJobTypes.push([DEVELOPMENT_VERIFICATION_JOB]);
  // Checks nobody asked for yet run one at a time and never take a lane from a
  // conversation or a merge.
  laneJobTypes.push([PREVERIFICATION_JOB, REGRESSION_JOB]);
  // A large download waits for its sender for up to hours. Copies between Spaces and imports run beside them.
  for (let lane = 0; lane < LINK_DOWNLOAD_LANES; lane += 1) laneJobTypes.push([LINK_DOWNLOAD_JOB, FILE_COPY_JOB, FILE_IMPORT_JOB]);
  // Drawing covers takes a processor and up to 2 GiB, and nobody waits for one.
  for (let lane = 0; lane < FILE_COVER_LANES; lane += 1) laneJobTypes.push([FILE_COVER_JOB]);
  const queue = PgJobQueueRepository.fromConfig(config, settleRunBehindJob);
  return startWorker(config, registry, queue, laneJobTypes, async () => {
    await recoverCodePatchDecisions(config).catch(error => log?.error(`[jobs-worker] code patch recovery failed: ${error instanceof Error ? error.message : String(error)}`));
    await settleAbandonedQuestionRefineTurns(pool).catch(error => log?.error(`[jobs-worker] question refine turn recovery failed: ${error instanceof Error ? error.message : String(error)}`));
    await recoverBundleDecisionJobs(config).catch(error => log?.error(`[jobs-worker] bundle decision recovery failed: ${error instanceof Error ? error.message : String(error)}`));
    await settleOrphanedRunLiveInputs(pool, config).catch(error => log?.error(`[jobs-worker] live input recovery failed: ${error instanceof Error ? error.message : String(error)}`));
    await retryPendingArchivesForConnectedHosts(pool).catch(error => log?.error(`[jobs-worker] host archive recovery failed: ${error instanceof Error ? error.message : String(error)}`));
    await lifecycle.recover(log);
  }, log);
}
