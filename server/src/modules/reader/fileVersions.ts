import { readableFileVersion } from "../files/index.js";
export { readableFileVersion } from "../files/index.js";
import { lockingTransaction, lockVersionForUse, type GateClosure, type ReadableVersion } from "../files/index.js";
import { HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { lockSourceRetrievalRelease } from "../sources/retrievalReleaseLocks.js";

/*
 * The document gate of one version of a PDF. `files` asks the places that show
 * it; the Reader adds nothing and always asks for the person alone, so that
 * nobody gets here by oversight, also not who can open the pages by it.
 */

const notFound = () => new HttpError(404, "Document not found");
const WIDTH: Readonly<Record<string, number>> = { private: 0, selected_users: 1, space_shared: 2 };

/** The widest visibility among the places through which the person reads the version. */
export const versionVisibility = (version: ReadableVersion): string =>
  version.uses.map((use) => use.visibility).reduce((widest, each) => (WIDTH[each] ?? 0) > (WIDTH[widest] ?? 0) ? each : widest);

/** The version that each transaction holds for its write. */
const held = new WeakMap<object, string>();

/**
 * The same gate for a write, holding the version until the transaction ends.
 * It comes before any row of the Reader is locked. The store's locks go one
 * way, so a transaction takes them once: asked again for the version it holds,
 * this only asks the gate, and another version is a defect. So is any version
 * after one that was not found: that answer ends the transaction. What else the
 * write needs from ahead of the file is locked `together`, only this one time.
 */
export async function holdFileVersion(
  tx: Queryable, identity: SpaceUserIdentity, versionId: string, together?: () => Promise<GateClosure>,
): Promise<ReadableVersion> {
  const transaction = lockingTransaction(tx), holds = held.get(transaction);
  if (holds === versionId) return readableFileVersion(tx, identity, versionId);
  if (holds) throw new Error("A transaction writes for one version of a file only");
  const version = await lockVersionForUse(tx, identity, versionId, lockSourceRetrievalRelease, await together?.());
  if (!version) throw notFound();
  held.set(transaction, versionId);
  return version;
}

/**
 * Whether annotations of this version can be shared with the Project of its
 * file: when a place shared with everybody in the Project shows this version
 * in full. That is the place's own policy, not what this person may read there.
 */
export const canShareAnnotations = (version: ReadableVersion): boolean =>
  version.project_id !== null && version.uses.some((use) => use.visibility === "space_shared" && use.access_level === "full");
