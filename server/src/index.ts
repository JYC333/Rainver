/**
 * Server entrypoint.
 *
 * Loads + validates config (fail-fast), builds the server, and listens. This
 * process serves the backend routes. Unknown `/api/v1/*` paths fail
 * closed with the local 404 catch-all. When the database is configured, it also
 * runs the unified jobs worker and in-process schedulers.
 */

import { startJobsWorker } from "./composition/jobsWorker.js";
import { buildServer } from "./server.js";
import { runShutdownSteps } from "./shutdown.js";
import {
  collectConfigDiagnostics,
  ConfigError,
  createConfigSnapshot,
  describeConfig,
  loadConfig,
} from "./config.js";
import { startBackgroundServices } from "./modules/scheduler/backgroundServices.js";
import { startAcpAgentSpecRefresh } from "./modules/acpAgents/index.js";
import { enforceBackupPolicy, BackupPolicyError } from "./modules/backups/guard.js";
import { startProviderProxyServer } from "./modules/providers/proxy/server.js";
import { createPluginHost } from "./composition/pluginHost.js";
import { BUILT_IN_PLUGINS } from "./modules/plugins/builtInPlugins.js";
import { runBuiltInSeeds } from "./db/seeds.js";
import { closeDbPool, getDbPool } from "./db/pool.js";
import { prepareOlderOriginals } from "./modules/files/index.js";
import { startConnectionMonitor, type ConnectionMonitor } from "./db/connectionMonitor.js";
import { assertLeastPrivilegeRuntimeRole } from "./db/runtimeRoles.js";
import { PgWorkspaceLocationRepository } from "./modules/projectFolders/workspaceLocations.js";
import { operationRuntime } from "./modules/systemActions/operations/runtime.js";
import { publishBuiltinHostCredential } from "./modules/hosts/builtinRegistration.js";

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      // Print to stderr without a stack trace or secrets, then exit non-zero.
      process.stderr.write(
        `[server] invalid configuration [${err.code}]: ${err.message}\n`,
      );
      process.exit(1);
    }
    if (err instanceof BackupPolicyError) {
      process.stderr.write(`[server] backup policy: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }

  try {
    enforceBackupPolicy(config);
  } catch (err) {
    if (err instanceof BackupPolicyError) {
      process.stderr.write(`[server] backup policy: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }

  // ADR 0031: an activated instance refuses to serve as its bootstrap owner.
  if (process.env.RAINVER_DB_REQUIRE_RUNTIME_ROLE === "1" && config.databaseUrl) {
    try {
      await assertLeastPrivilegeRuntimeRole(getDbPool(config.databaseUrl));
    } catch (err) {
      process.stderr.write(`[server] database role: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
  }

  const pluginHost = createPluginHost(BUILT_IN_PLUGINS);

  const app = buildServer(config, { pluginHost });
  for (const diagnostic of collectConfigDiagnostics(process.env, config)) {
    app.log.warn(`[server] config [${diagnostic.code}]: ${diagnostic.message}`);
  }
  const snapshot = createConfigSnapshot(config);
  app.log.info(
    `[server] starting (${describeConfig(config)}) ` +
      `config_schema=${snapshot.schema_version} config_hash=${snapshot.content_hash.slice(0, 12)}` +
      ` plugins=${pluginHost.pluginCount}`,
  );

  let connectionMonitor: ConnectionMonitor | null = null;
  let background: ReturnType<typeof startBackgroundServices> | null = null;
  let proxyStartup: ReturnType<typeof startProviderProxyServer> | null = null;
  let httpStartup: Promise<string> | null = null;
  let acpRefresh: Awaited<ReturnType<typeof startAcpAgentSpecRefresh>> = null;

  let shuttingDown = false;
  const shutdown = async (reason: string, startupFailed = false): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info(`[server] shutting down (${reason})`);
    const exitCode = await runShutdownSteps([
      { name: "ACP adapter refresh", run: () => acpRefresh?.stop() },
      { name: "worker", run: () => background?.worker?.stop() },
      { name: "scheduler", run: () => background?.scheduler.stop() },
      { name: "provider proxy", run: async () => {
        const proxy = await proxyStartup?.catch(() => null);
        await proxy?.close();
      } },
      { name: "HTTP server", run: async () => {
        await httpStartup?.catch(() => undefined);
        await app.close();
      } },
      { name: "database connection monitor", run: () => connectionMonitor?.stop() },
      { name: "database pool", run: () => {
        if (config.databaseUrl) return closeDbPool(config.databaseUrl);
      } },
    ], (step, error) => app.log.error(error, `[server] failed to stop ${step}`));
    process.exit(startupFailed ? 1 : exitCode);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  if (config.databaseUrl) {
    await prepareOlderOriginals(config, getDbPool(config.databaseUrl), {
      info: (message) => app.log.info(message), warn: (message) => app.log.warn(message),
    }).catch((err) => app.log.error(err, "[files] preparing saved originals failed"));
    if (shuttingDown) return;
  }

  try {
    // Registrations are built when first used: a wrong one stops the start here, not a person's request later.
    if (config.databaseUrl) (await operationRuntime(config)).registrations.buildAll();
    if (shuttingDown) return;
    proxyStartup = startProviderProxyServer(config);
    const providerProxy = await proxyStartup;
    if (shuttingDown) return;
    app.log.info(`[server] provider proxy listening on ${providerProxy.baseUrl}`);
    // Before any Host can connect: it is asked only about the agents loaded here.
    acpRefresh = await startAcpAgentSpecRefresh(config, { error: (message) => app.log.error(message) });
    if (shuttingDown) {
      acpRefresh?.stop();
      return;
    }
    httpStartup = app.listen({ host: config.host, port: config.port });
    await httpStartup;
  } catch (err) {
    app.log.error(err, "[server] failed to start");
    if (shuttingDown) return;
    await shutdown("startup failure", true);
    return;
  }

  if (shuttingDown) return;
  if (config.databaseUrl) {
    connectionMonitor = startConnectionMonitor(config.databaseUrl, app.log);
    const db = getDbPool(config.databaseUrl);
    await new PgWorkspaceLocationRepository(db).refreshServerLocations(config.workspaceRoot).catch((err) => {
      app.log.error(err, "[workspace-locations] server Location refresh failed");
    });
    if (shuttingDown) return;
    // The instance's own execution host registers itself: the daemon inside
    // `sandbox-runner` is waiting on this file and cannot come up without it.
    await publishBuiltinHostCredential(db, config, (message) => app.log.info(message)).catch((err) => {
      app.log.error(err, "[hosts] could not publish the built-in host credential");
    });
    if (shuttingDown) return;
    void runBuiltInSeeds(db, {
      info: (msg) => app.log.info(msg),
      error: (err, msg) => app.log.error(err, msg),
    }, config.catalogRoot).catch((err) => app.log.error(err, "[seeds] built-in seed failed"));
  }

  const backgroundLog = {
    info: (message: string) => app.log.info(message),
    warn: (message: string) => app.log.warn(message),
    error: (message: string) => app.log.error(message),
  };
  background = startBackgroundServices(config, startJobsWorker(config, backgroundLog, pluginHost), backgroundLog, pluginHost);
  if (background.worker) {
    app.log.info(`[server] jobs worker active (${background.worker.worker_id})`);
  }
}

void main();
