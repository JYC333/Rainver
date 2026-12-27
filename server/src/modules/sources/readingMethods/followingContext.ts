import { readingProjectContext } from "./context.js";
import { readingRunContextWith } from "./followingRead.js";

export {
  followingReadingContext, savedFollowingRef, followingRefOf, withFollowingContext, FOLLOWING_ANALYSIS_INSTRUCTION,
  type ReadingFollowingRef,
} from "./followingRead.js";

export const readingRunContext = readingRunContextWith.bind(null, readingProjectContext);
