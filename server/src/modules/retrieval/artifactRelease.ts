import { requireDatabaseReadAuthority } from "../../db/readAuthority.js";
import type { retrievalArtifactWithheldWith } from "./artifactReleaseRead.js";
import type { JobEnvelopeForHandler } from "../jobs/handlerRegistry.js";
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";

export { RetrievalArtifactWithheld, withheldRetrievalRefs } from "./artifactReleaseRead.js";

export type SettleRetrievalArtifact = <T>(
  db: Queryable, identity: SpaceUserIdentity, artifact: { artifact_type: string; metadata_json: unknown },
  write: (tx: Queryable) => Promise<T>, job?: JobEnvelopeForHandler,
) => Promise<T>;

export async function retrievalArtifactWithheld(
  db: Queryable, identity: SpaceUserIdentity, artifact: Parameters<typeof retrievalArtifactWithheldWith>[3],
  reason: string | null, options?: Parameters<typeof retrievalArtifactWithheldWith>[5],
): Promise<boolean> {
  return requireDatabaseReadAuthority(db).retrievalArtifactWithheld(db, identity, artifact, reason, options);
}

export const settleRetrievalArtifact: SettleRetrievalArtifact = async (db, ...args) =>
  requireDatabaseReadAuthority(db).settleRetrievalArtifact(db, ...args);
