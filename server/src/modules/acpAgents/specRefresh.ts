import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { AcpAgentService } from "./service.js";

const REFRESH_INTERVAL_MS = 60_000;

/**
 * Loads the enabled registry agents into this process's adapter catalog and
 * keeps them fresh. Writes republish immediately in the process that made
 * them; the timer is for everyone else. Resolves once the stored agents are
 * loaded: await it before listening, or a Host that reconnects first is not
 * asked about them and reports them gone. The registry itself is read after.
 */
export async function startAcpAgentSpecRefresh(
  config: ServerConfig,
  log: { error(message: string): void },
): Promise<{ stop(): void } | null> {
  if (!config.databaseUrl) return null;
  const service = new AcpAgentService(getDbPool(config.databaseUrl));
  const failed = (error: unknown) =>
    log.error(`[acp-agents] adapter refresh failed: ${error instanceof Error ? error.message : String(error)}`);
  const refresh = () => service.refreshRuntimeAdapterSpecs().catch(failed);
  await service.loadRuntimeAdapterSpecs().catch(failed);
  void refresh();
  const timer = setInterval(refresh, REFRESH_INTERVAL_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
