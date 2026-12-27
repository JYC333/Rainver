import { projectBriefingScope } from "../briefing/projectScope.js";
import { topicScopeWith } from "./scopeRead.js";

export { TOPIC_METHOD, topicKey, goalOfKey } from "./scopeKey.js";
export const topicScope = topicScopeWith.bind(null, projectBriefingScope);
