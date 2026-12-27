import { readingItemContext, readingProjectContext } from "../../sources/readingMethods/context.js";
import { readingMethodContextWith } from "./methodReadContext.js";

export const readingMethodContext = readingMethodContextWith.bind(null, { readingItemContext, readingProjectContext });
