import type { ServerModule } from "../../gateway/routeRegistry.js";
import { registerRoutes } from "./routes.js";

export const acpAgentsModule: ServerModule = { name: "acpAgents", registerRoutes };

export { AcpAgentService, acpAgentRuntimeKey } from "./service.js";
export { __setAcpRegistryForTests, type AcpRegistryEntry } from "./registry.js";
export { startAcpAgentSpecRefresh } from "./specRefresh.js";
