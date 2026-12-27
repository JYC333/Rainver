import { NOTE_CITATION_TOKENS_SQL } from "../../db/schema/noteCitationTokens.js";
import { withScanSettings, type Queryable } from "../routeUtils/common.js";

/** What the index keeps whole. An id of any other form is never one of its words. */
const INDEXED_ID = /^[a-zA-Z0-9_-]{1,36}$/;

/**
 * Notes of these Spaces that may cite `id` in a link or pointer: every one that does, and others, among them each Note
 * with an encoded link. Null for an id the index cannot hold: any Note may cite it.
 *
 * Only narrows what a reader goes on to check: the caller still asks for each Note's access, Source lineage and exact
 * citation, and never lets a candidate, or how many there are, be seen.
 */
export async function noteCitationCandidates(db: Queryable, spaces: readonly string[], id: string): Promise<string[] | null> {
  if (!INDEXED_ID.test(id)) return null;
  // The planner counts the words of a Note as free to compute, when each has its whole body opened and split: up to
  // thousands of Notes it reads them all, hundreds of times slower than the index. So the index is the only way left it.
  return withScanSettings(db, { enable_seqscan: "off" }, async tx => (await tx.query<{ id: string }>(
    `WITH cited AS MATERIALIZED (
       SELECT object_id, space_id, status FROM notes WHERE ${NOTE_CITATION_TOKENS_SQL} && ARRAY[$2::text, 'encoded_url']
     ) SELECT object_id AS id FROM cited WHERE space_id=ANY($1::varchar[]) AND status <> 'deleted'`, [spaces, id])).rows.map(row => row.id));
}
