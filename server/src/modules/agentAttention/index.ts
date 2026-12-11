import type { ServerModule } from "../../gateway/routeRegistry.js";
import { registerRoutes } from "./routes.js";
export const agentAttentionModule: ServerModule = { name: "agentAttention", registerRoutes };

export { readAttentionSnapshot, acquireAttentionSnapshotCache, attentionBaseline, framePage, type AttentionSnapshot } from "./snapshot.js";
