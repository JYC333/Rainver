import { createServerApp } from "../src/gateway/appShell.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { fileUseSites } from "../src/modules/files/useSites.js";
import { runFinalizationReconcilerRegistry } from "../src/modules/runs/finalizationReconcilerRegistry.js";
import { providerTaskRunPreparers } from "../src/modules/runs/providerTaskRunHandler.js";
import { registeredJobHandlers } from "../src/modules/jobs/handlerCatalog.js";
import { createPluginHost } from "../src/composition/pluginHost.js";
import { createLifecycleProbe, jobId } from "./fixtures/pluginOperation/lifecycleRuntime.js";
import { DEVELOPMENT_VERIFICATION_JOB } from "@rainver/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { FILE_COPY_JOB } from "../src/modules/files/copies.js";
import { FILE_COVER_JOB } from "../src/modules/files/covers.js";
import { FILE_IMPORT_JOB } from "../src/modules/files/imports.js";
import { LINK_DOWNLOAD_JOB } from "../src/modules/files/linkDownload.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { RunRecoveryLoop } from "../src/modules/jobs/runRecoveryLoop.js";
import { startJobWorkerLoops } from "../src/modules/jobs/workerPool.js";
import { startJobsWorker } from "../src/composition/jobsWorker.js";
import { PREVERIFICATION_JOB } from "../src/modules/projectFolders/workspacePreverification.js";
import { REGRESSION_JOB } from "../src/modules/hosts/workspaceRegression.js";

afterEach(() => vi.useRealTimers());

describe("startJobsWorker", () => {
  it("does not start without a configured database", () => {
    expect(startJobsWorker(loadConfig({}))).toBeNull();
  });

  it("reads isolated core type snapshots without registering worker contributions", async () => {
    const config = loadConfig({ SERVER_DATABASE_URL: "postgresql://unused/catalog" });
    const noDatabase = loadConfig({});
    const app = createServerApp(config, { logger: false });
    const noDatabaseApp = createServerApp(noDatabase, { logger: false });
    const registerPreparer = vi.spyOn(providerTaskRunPreparers, "register");
    const registerFileUse = vi.spyOn(fileUseSites, "register");
    const registerFinalizer = vi.spyOn(runFinalizationReconcilerRegistry, "register");
    const registerHandler = vi.spyOn(JobHandlerRegistry.prototype, "register");
    try {
      const [types, concurrent] = await Promise.all([
        registeredJobHandlers(config), registeredJobHandlers(config),
      ]);
      expect(types).toContain("agent_run");
      expect(types).toEqual([...new Set(types)].sort());
      expect(registerHandler).toHaveBeenCalledTimes(types.length);
      types.length = 0;
      expect(await registeredJobHandlers(config)).toEqual(concurrent);
      expect(registerHandler).toHaveBeenCalledTimes(concurrent.length);
      const withoutDb = await registeredJobHandlers(noDatabase);
      expect(withoutDb).not.toContain("agent_run");
      expect(await registeredJobHandlers(config)).toEqual(concurrent);
      expect(registerPreparer).not.toHaveBeenCalled();
      expect(registerFileUse).not.toHaveBeenCalled();
      expect(registerFinalizer).not.toHaveBeenCalled();
    } finally {
      registerHandler.mockRestore();
      registerPreparer.mockRestore();
      registerFileUse.mockRestore();
      registerFinalizer.mockRestore();
      await app.close();
      await noDatabaseApp.close();
    }
  });

  it("uses distinct claim identities that fit jobs.claimed_by for every worker lane", async () => {
    vi.useFakeTimers();
    const claimNext = vi.spyOn(PgJobQueueRepository.prototype, "claimNext").mockResolvedValue(null);
    const config = loadConfig({ SERVER_DATABASE_URL: "postgresql://unused/unused", JOBS_WORKER_CONCURRENCY: "64" });
    const app = createServerApp(config, { logger: false });
    const pluginHost = createPluginHost([createLifecycleProbe()]);
    pluginHost.activate(app, config);
    const worker = startJobsWorker(config, undefined, pluginHost)!;
    const registerHandler = vi.spyOn(JobHandlerRegistry.prototype, "register");
    try {
      const publicTypes = await registeredJobHandlers(config);
      expect(publicTypes).toContain("agent_run");
      expect(publicTypes).not.toContain(jobId);
      expect(registerHandler).not.toHaveBeenCalled();
      expect(worker.registry.registeredJobTypes()).toEqual([...publicTypes, jobId].sort());
      const claims = claimNext.mock.calls;
      expect(claims).toHaveLength(69);
      expect(new Set(claims.flatMap(([, types]) => types))).toEqual(new Set(worker.registry.registeredJobTypes()));
      expect(claims.map(([, jobTypes]) => jobTypes)).toEqual(expect.arrayContaining([
        [DEVELOPMENT_VERIFICATION_JOB], [PREVERIFICATION_JOB, REGRESSION_JOB], [LINK_DOWNLOAD_JOB, FILE_COPY_JOB, FILE_IMPORT_JOB], [FILE_COVER_JOB],
      ]));
      const owners = claims.map(([owner]) => owner);
      expect(new Set(owners)).toEqual(new Set(
        Array.from({ length: 69 }, (_, index) => `${worker.worker_id}:${index}`),
      ));
      expect(Math.max(...owners.map(owner => owner.length))).toBeLessThanOrEqual(53);
    } finally {
      registerHandler.mockRestore();
      await worker.stop();
      claimNext.mockRestore();
      await app.close();
    }
  });

  it("stops scheduling recovery while business lanes are still draining", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const business = new Promise<void>(resolve => { release = resolve; });
    const recover = vi.fn(async () => {});
    const recovery = new RunRecoveryLoop(recover, 60_000, vi.fn());
    const stop = startJobWorkerLoops(() => business, recovery);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(recover).toHaveBeenCalledTimes(1);
      const stopped = vi.fn();
      const stopping = stop().then(stopped);
      await vi.advanceTimersByTimeAsync(240_000);
      expect(recover).toHaveBeenCalledTimes(1);
      expect(stopped).not.toHaveBeenCalled();
      release();
      await stopping;
      expect(stopped).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await stop();
    }
  });
});
