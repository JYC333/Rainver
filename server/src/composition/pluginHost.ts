import type { RainverPlugin } from "@rainver/protocol";
import { noteDraftPort } from "../modules/knowledge/noteDraftOperations.js";
import { PluginHost } from "../modules/plugins/host/index.js";

/** Product ports exposed by the server's official PluginHost. */
export function createPluginHost(plugins: readonly RainverPlugin[]): PluginHost {
  return new PluginHost(plugins, noteDraftPort);
}
