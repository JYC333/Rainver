import type { ServerModule } from "../../gateway/routeRegistry.js";
import { registerRoutes } from "./routes.js";
export const agentAttentionModule: ServerModule = { name: "agentAttention", registerRoutes };

export { acquireAttentionSnapshotCache } from "./viewerProjections.js";
export { readAttentionSnapshot, readAttentionTurn, attentionBaseline, framePage, readConversationStatuses, type AttentionSnapshot, type FrameFields } from "./snapshot.js";
