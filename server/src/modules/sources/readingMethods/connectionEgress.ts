import { readingProviderOf } from "../../prompts/reading/generationContract.js";
import { assertRevisionProvider } from "../../prompts/reading/revisionProvider.js";
import { HttpError, type Queryable } from "../../routeUtils/common.js";
import type { RunRecord } from "../../runs/runRepositoryTypes.js";
import { runDestination } from "../../runtimeContext/runDestination.js";
import { assertSourceEgressAllowedForDestination, assertSourcePromptEgressAllowed } from "../sourcePromptEgress.js";
import type { SourceConnectionRow } from "../sourceRepositoryRows.js";

/** Current Source consent and destination for the Run's selected execution route. */
export async function assertReadingConnectionEgress(db: Queryable, run: RunRecord, connectionId: string | null): Promise<void> {
  if (!connectionId) return;
  const source = (await db.query<SourceConnectionRow>(
    `SELECT * FROM source_connections WHERE id=$1 AND space_id=$2 AND deleted_at IS NULL AND status<>'archived'`,
    [connectionId, run.space_id],
  )).rows[0];
  if (!source) throw new HttpError(403, "Source unavailable");

  const provider = readingProviderOf(run);
  if (provider) {
    if (run.execution_kind !== "provider_task" || (run.model_provider_id && run.model_provider_id !== provider.id)) {
      throw new HttpError(403, "Reading ProviderTask destination mismatch");
    }
    await assertRevisionProvider(db, { spaceId: run.space_id, userId: run.instructed_by_user_id! }, provider, connectionId);
  } else if (run.runtime_key) {
    await assertSourceEgressAllowedForDestination(db, source, await runDestination(db, run.space_id, run));
  } else if (run.agent_id && run.requested_runtime_profile_id) {
    await assertSourcePromptEgressAllowed(db, source, run.agent_id, run.requested_runtime_profile_id);
  }
}
