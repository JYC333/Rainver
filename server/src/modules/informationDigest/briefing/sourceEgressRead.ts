import { HttpError, type Queryable } from "../../routeUtils/common.js";
import { assertSourceEgressAllowedForDestination, assertSourcePromptEgressAllowed } from "../../sources/sourcePromptEgress.js";
import type { SourceConnectionRow } from "../../sources/sourceRepositoryRows.js";
import type { BriefingEgress } from "./execution.js";

/** Whether a Source consents to this execution's model destination; the one Sources gate, never a copy. */
export async function sourceEgressAllowed(db: Queryable, spaceId: string, connectionId: string, execution: BriefingEgress): Promise<boolean> {
  const connection = (await db.query<SourceConnectionRow>(
    `SELECT * FROM source_connections WHERE id = $1 AND space_id = $2 AND deleted_at IS NULL`,
    [connectionId, spaceId],
  )).rows[0];
  if (!connection) return false;
  try {
    if ("destination" in execution) await assertSourceEgressAllowedForDestination(db, connection, execution.destination);
    else await assertSourcePromptEgressAllowed(db, connection, execution.agent_id, execution.runtime_profile_id);
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.statusCode === 403) return false;
    throw error;
  }
}
