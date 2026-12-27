import type { Queryable, SpaceUserIdentity } from "../modules/routeUtils/common.js";
import type { JobEnvelopeForHandler } from "../modules/jobs/handlerRegistry.js";
import { decideContentWithArtifactRelease } from "../modules/access/artifactContentDecision.js";
import { createPointerRegistry } from "../modules/crossSpaceRetrieval/pointerRegistry.js";
import { CrossSpacePointerReaderWithRegistry } from "../modules/crossSpaceRetrieval/pointerRead.js";
import { inquiryRetrievalAdapter, inquiryRetrievalRegistry } from "../modules/inquiry/retrievalAdapter.js";
import { knowledgeRetrievalAdapter, knowledgeRetrievalRegistry } from "../modules/knowledge/retrievalAdapter.js";
import { memoryRetrievalAdapter, memoryRetrievalRegistry } from "../modules/memory/retrievalAdapter.js";
import { projectRetrievalAdapter, projectRetrievalRegistry } from "../modules/projects/retrievalAdapter.js";
import { retrievalArtifactWithheldWith, settleRetrievalArtifactWith, type ArtifactReleaseAuthority } from "../modules/retrieval/artifactReleaseRead.js";
import { pinReportReleaseBatchWith } from "../modules/retrieval/reportBatchRead.js";
import { sourceRetrievalAdapter, sourceRetrievalRegistry } from "../modules/sources/retrievalAdapter.js";
import { briefReadableWith } from "../modules/projects/briefLineageAccess.js";
import { briefReachesExecutionWith } from "../modules/informationDigest/briefing/briefEgressRead.js";
import { projectBriefingScopeWith } from "../modules/informationDigest/briefing/projectScopeRead.js";
import { adapterForRowWith } from "../modules/informationDigest/briefing/readScopeAdapter.js";
import { topicScopeWith } from "../modules/informationDigest/topics/scopeRead.js";
import { themeRunReadableWith } from "../modules/informationDigest/topics/runAccess.js";
import { directContentRootGrantsWith } from "../modules/agents/directContentRootRead.js";
import { normalizedArtifactBodyReadableWith } from "../modules/artifacts/normalizedArtifactBodyRead.js";
import { researchReportSourcesHeldWith } from "../modules/projectResearch/researchReportSourceRead.js";
import { assertResearchArtifactReadableWith } from "../modules/projectResearch/researchArtifactRead.js";
import { unreadableOriginCopiesWith } from "../modules/sources/normalizedSourceReadAccess.js";
import type { DomainRunReadGate } from "../modules/runs/visibleRunRead.js";
import type { ReadInternalOrigins } from "../modules/retrieval/lineageReadTypes.js";
import { readableInternalOriginsWith } from "../modules/sources/internalOriginRead.js";
import { readableObjectLineageWith } from "../modules/retrieval/objectLineageAccess.js";
import { lineageReleaseWith } from "../modules/retrieval/lineageReleaseAccess.js";
import { readingContexts } from "../modules/sources/readingMethods/contextRead.js";
import { deepReadingChecks } from "../modules/sources/deepReading/historyAccess.js";
import { assertSourceCollectionContextWith } from "../modules/sources/goals/collectionHistoryAccess.js";
import { readingMethodContextWith } from "../modules/prompts/reading/methodReadContext.js";
import { assertGenerationReadableWith } from "../modules/prompts/reading/generationReadAccess.js";
import { assertSampleAuthorityWith } from "../modules/prompts/reading/sampleReadAccess.js";
import { assertReadingTrialReadableWith } from "../modules/prompts/reading/trialRead.js";
import { readingRunReadableWith } from "../modules/prompts/reading/runReadAccess.js";

export const readableInternalOrigins: ReadInternalOrigins = (db, identity, origins, options) =>
  readableInternalOriginsWith(domainRunReadGate, normalizedArtifactBodyReadable, db, identity, origins, options);

const readObjectLineage = readableObjectLineageWith.bind(null, readableInternalOrigins);
const unreadableOriginCopies = unreadableOriginCopiesWith.bind(null, readObjectLineage);
const directContentRootGrants = directContentRootGrantsWith.bind(null, unreadableOriginCopies);
const reportSourcesHeld = researchReportSourcesHeldWith.bind(null, directContentRootGrants);
const assertResearchArtifactReadable = assertResearchArtifactReadableWith.bind(null, reportSourcesHeld);
const normalizedArtifactBodyReadable = normalizedArtifactBodyReadableWith.bind(null, assertResearchArtifactReadable);

// The Reading gate's recursive lineage uses the same authority on the
// caller's queryable. Keep this wiring independent of the dispatch handlers.
const releaseObjectLineage = lineageReleaseWith.bind(null, readableInternalOrigins);
const contexts = readingContexts(readObjectLineage, releaseObjectLineage);
const projectScope = projectBriefingScopeWith.bind(
  null, briefReadableWith.bind(null, readObjectLineage), briefReachesExecutionWith.bind(null, releaseObjectLineage),
);
const topicScope = topicScopeWith.bind(null, projectScope);
const scopeAdapter = adapterForRowWith.bind(null, topicScope, projectScope);
const assertGenerationReadable = assertGenerationReadableWith.bind(null, readingMethodContextWith.bind(null, contexts));
export { sourceRetrievalAdapter, sourceRetrievalRegistry };
export const personalAggregatedRetrievalRegistry = createPointerRegistry([
  knowledgeRetrievalAdapter, memoryRetrievalAdapter, projectRetrievalAdapter, sourceRetrievalAdapter, inquiryRetrievalAdapter,
]);

const registries = {
  knowledge: knowledgeRetrievalRegistry,
  memory: memoryRetrievalRegistry,
  source: sourceRetrievalRegistry,
  project: projectRetrievalRegistry,
  inquiry: inquiryRetrievalRegistry,
};
export const pinReportReleaseBatch = pinReportReleaseBatchWith.bind(null, Object.values(registries));
const artifactReleaseAuthority: ArtifactReleaseAuthority = {
  registries,
  pinReportReleaseBatch,
  decideContent: (...args) => decideContent(...args),
  authorizeStoredPointer(db, userId, artifactId, auditReads, options) {
    return new CrossSpacePointerReaderWithRegistry(db, personalAggregatedRetrievalRegistry, auditReads)
      .authorizeStoredResult(userId, { artifact_id: artifactId }, options);
  },
};
export const retrievalArtifactWithheld = retrievalArtifactWithheldWith.bind(null, artifactReleaseAuthority);
export function settleRetrievalArtifact<T>(
  db: Queryable, identity: SpaceUserIdentity, artifact: { artifact_type: string; metadata_json: unknown },
  write: (tx: Queryable) => Promise<T>, job?: JobEnvelopeForHandler,
): Promise<T> {
  return settleRetrievalArtifactWith(artifactReleaseAuthority, db, identity, artifact, write, job);
}
export const decideContentWithRelease = decideContentWithArtifactRelease.bind(null, assertResearchArtifactReadable);
export const decideContent = decideContentWithRelease.bind(null, retrievalArtifactWithheld);

const assertSampleAuthority = assertSampleAuthorityWith.bind(null, (db, identity, type, id, options = {}) =>
  decideContent(db, identity, type, id, options));
const assertReadingTrialReadable = assertReadingTrialReadableWith.bind(null, {
  ...contexts, assertGenerationReadable, assertSampleAuthority,
});

export const readingRunReadable = readingRunReadableWith.bind(null, {
  ...contexts, ...deepReadingChecks(contexts), assertGenerationReadable, assertReadingTrialReadable,
  assertSourceCollectionContext: assertSourceCollectionContextWith.bind(null, contexts.readingProjectContext),
});
export const themeRunReadable = themeRunReadableWith.bind(null, scopeAdapter);

/** Shared by the Run repository and authorization-only reads of Run origins. */
export const domainRunReadGate: DomainRunReadGate = {
  reading: readingRunReadable,
  theme: themeRunReadable,
  async noteDraft(db, run, userId) {
    return (await import("../modules/plugins/noteDraftPort.js")).draftRunReadable(db, run, userId);
  },
};
