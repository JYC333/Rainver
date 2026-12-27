import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import { readableObjectLineage } from "../retrieval/objectSourceConnections.js";
import { sourcedObjectKey } from "../retrieval/objectLineageRead.js";
import { legacyDefinitionCitations } from "./legacyDefinitionCitations.js";
export { legacyDefinitionCitations } from "./legacyDefinitionCitations.js";

/**
 * Whether such a legacy definition Proposal's title and Brief text must be
 * withheld from this person now: they read the whole Source lineage of every
 * object it cites (`readableObjectLineage`, the Brief's own read rule), or it
 * is shown as its type label. Acceptance keeps these citations unbound
 * (`composeDefinitionBrief`).
 */
export async function legacyDefinitionWithheld(
  db: Queryable, identity: SpaceUserIdentity, proposal: { proposal_type: string; payload_json: unknown },
): Promise<boolean> {
  const refs = legacyDefinitionCitations(proposal.proposal_type, proposal.payload_json);
  if (refs === undefined) return false;
  if (refs === null) return true;
  if (!refs.length) return false;
  const readable = await readableObjectLineage(db, identity, refs);
  return refs.some(ref => !readable.has(sourcedObjectKey(ref)));
}
