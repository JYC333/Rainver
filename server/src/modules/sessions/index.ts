import type { ServerModule } from "../../gateway/routeRegistry.js";
import { registerRoutes } from "./routes.js";

export const sessionsModule: ServerModule = {
  name: "sessions",
  registerRoutes,
};

export {
  __setExecutionContextServiceFactoryForTests,
  __setSessionIdentityForTests,
  __setSessionServicesFactoryForTests,
} from "./routes.js";

export { visibleRoomTranscriptSql, visibleRoomTranscriptAgainstHeadSql, visibleMessagePathSql, visibleMessagePathAgainstHeadSql } from "./messagePath.js";
export { messageStartedRunSql, openHumanQuestionSql } from "./messagePath.js";
export { attentionSessionReadSql, assertConversationReadable, replyRevisionSql } from "./attentionRead.js";
