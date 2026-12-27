import { briefReadableByAll } from "../../projects/briefReadability.js";
import { briefReachesExecution } from "./execution.js";
import { projectBriefingScopeWith } from "./projectScopeRead.js";

export const projectBriefingScope = projectBriefingScopeWith.bind(null, briefReadableByAll, briefReachesExecution);
