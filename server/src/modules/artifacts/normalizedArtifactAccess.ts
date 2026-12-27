import { assertResearchArtifactReadable } from "../projectResearch/reportAccess.js";
import { normalizedArtifactBodyReadableWith } from "./normalizedArtifactBodyRead.js";

export const normalizedArtifactBodyReadable = normalizedArtifactBodyReadableWith.bind(null, assertResearchArtifactReadable);
