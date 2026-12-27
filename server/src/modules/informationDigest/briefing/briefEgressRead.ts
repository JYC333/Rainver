import type { Queryable } from "../../routeUtils/common.js";
import { resolveAgentPromptEgressDestination } from "../../sources/sourcePromptEgress.js";
import type { ReleaseObjectLineage } from "../../retrieval/lineageReadTypes.js";
import { sourcedObjectKey } from "../../retrieval/objectLineageRead.js";
import type { BriefingEgress } from "./execution.js";

/**
 * Whether a Brief version may frame a briefing run on this execution: its
 * whole Source lineage released to every audience member, the execution's
 * Agent (`allowed_agent_ids`) and its model destination (`lineageRelease`).
 * A Brief restates what it cites, so it needs what its citations need.
 */
export async function briefReachesExecutionWith(
  lineageRelease: ReleaseObjectLineage,
  db: Queryable, spaceId: string, briefId: string, audience: readonly string[], execution: BriefingEgress,
): Promise<boolean> {
  if (!audience.length) return false;
  const destination = "destination" in execution
    ? execution.destination
    : await resolveAgentPromptEgressDestination(db, spaceId, execution.agent_id, execution.runtime_profile_id);
  const agentId = "agent_id" in execution ? execution.agent_id : null;
  const ref = { resource_type: "project_brief_version", id: briefId };
  for (const viewerUserId of [...new Set(audience)].sort()) {
    const released = await lineageRelease(db, spaceId, [ref], { viewerUserId, agentId, destination });
    if (released.get(sourcedObjectKey(ref)) !== null) return false;
  }
  return true;
}
