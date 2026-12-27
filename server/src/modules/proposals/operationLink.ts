import type { Queryable } from "../routeUtils/common.js";

/** `proposals.operation_request_linked`: set when an approval request is recorded, outlives its retention. */
export async function isProposalDurablyLinked(db: Queryable, id: string, spaceId: string): Promise<boolean> {
  return (await db.query<{linked: boolean}>('SELECT operation_request_linked AS linked FROM proposals WHERE id=$1 AND space_id=$2', [id, spaceId])).rows[0]?.linked === true;
}
