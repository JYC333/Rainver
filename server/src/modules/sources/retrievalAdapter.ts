import { readableLineages } from "../retrieval/objectSourceConnections.js";
import { createSourceRetrieval } from "./retrievalAdapterRead.js";

export const { sourceRetrievalAdapter, sourceRetrievalRegistry } = createSourceRetrieval(readableLineages);
