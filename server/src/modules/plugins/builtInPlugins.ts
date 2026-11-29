import type { RainverPlugin } from "@rainver/protocol";
import { loadOfficialPluginPackages } from "./packageLoader.js";

/**
 * Runtime official plugins bundled with this server build.
 *
 * Source lives under `plugins/official/*`. The server loads the compiled
 * operation packages admitted by the build index at startup.
 */
export const BUILT_IN_PLUGINS: readonly RainverPlugin[] = await loadOfficialPluginPackages();
