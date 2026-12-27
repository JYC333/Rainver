import { readingProjectContext } from "../readingMethods/context.js";
import { assertSourceCollectionContextWith } from "./collectionHistoryAccess.js";

export { freezeCollectionContext, sourceCollectionContextOf, type SourceCollectionContext } from "./collectionRunContract.js";

export const assertSourceCollectionContext = assertSourceCollectionContextWith.bind(null, readingProjectContext);
