import { readVersion, type ReadableVersion } from "./reads.js";
import { HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";

export async function readableFileVersion(db: Queryable, identity: SpaceUserIdentity, versionId: string): Promise<ReadableVersion> {
  const version = await readVersion(db, { ...identity, includeOversight: false }, versionId);
  if (!version) throw new HttpError(404, "Document not found");
  return version;
}
