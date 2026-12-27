import { loadConfig } from "../../src/config.js";
import { composeServerRuntime } from "../../src/composition/runtime.js";

/** Config for direct service calls that have no HTTP app or worker entry. */
export function loadRuntimeConfig(...args: Parameters<typeof loadConfig>): ReturnType<typeof loadConfig> {
  return runtimeConfig(loadConfig(...args));
}

export function runtimeConfig<T extends ReturnType<typeof loadConfig>>(config: T): T {
  composeServerRuntime(config);
  return config;
}
