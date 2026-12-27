import { readingProjectContext } from "../readingMethods/context.js";
import { deepReadingChecks } from "./historyAccess.js";

export { deepReadOf, type DeepReadContract, type DeepReadInput } from "./runContract.js";
export { DeepReadPurposeUnavailable } from "./historyAccess.js";

export const { deepReadingContext, assertDeepReadingAccess } = deepReadingChecks({ readingProjectContext });
