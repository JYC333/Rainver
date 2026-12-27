import type { ServerConfig } from "../../config.js";

const catalogs = new WeakMap<ServerConfig, () => Promise<readonly string[]>>();

export function bindJobHandlerCatalog(config: ServerConfig, load: () => Promise<readonly string[]>): void {
  if (!catalogs.has(config)) catalogs.set(config, load);
}

export async function registeredJobHandlers(config: ServerConfig): Promise<string[]> {
  const load = catalogs.get(config);
  if (!load) throw new Error("Job handler catalog is not composed for this server configuration");
  return [...await load()];
}
