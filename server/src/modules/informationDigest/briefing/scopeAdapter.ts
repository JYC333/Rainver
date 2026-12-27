import { topicScope } from "../topics/scope.js";
import { projectBriefingScope } from "./projectScope.js";
import { adapterForRowWith } from "./readScopeAdapter.js";

export const adapterForRow = adapterForRowWith.bind(null, topicScope, projectBriefingScope);
