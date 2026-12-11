import { HttpError, type Queryable } from "../routeUtils/common.js";
import { PgRunRepository } from "../runs/repository.js";
import { namedOnly, personReadEntry, pointerAt } from "../systemActions/personReadEntry.js";
import { PgRouteDecisionRepository } from "./repository.js";

/**
 * What the model receives of a Run's route decision: the route it took and when — never the reason, the
 * hints, the other candidates, the rejections or the score traces (they name and judge the Space's other
 * runtime profiles and Hosts, which this read does not gate).
 */
const ROUTE_DECISION_MODEL_FIELDS = [
  "id", "run_id", "attempt_number", "status", "selected_runtime_profile_id", "selected_runtime_key",
  "selected_model_provider_id", "created_at",
] as const;

/**
 * One Run's latest route decision, as its page reads it: the Run's own read gate (`getVisibleRun`), then the
 * newest decision of its newest attempt; a Run the reader cannot see, or one never routed, is not found. The
 * personal Assistant's model receives only the selected route, its status, attempt and time; the row names the
 * Run alone (`namedOnly`) and pins nothing.
 */
export const runRouteDecisionPersonRead = personReadEntry({
  id: "runs.route_decision", resource: "run", url: "/api/v1/runs/:runId/route-decision",
  deps: (db: Queryable) => ({ db }),
  pointers: (_row, { params }) => [namedOnly(pointerAt("run", params, "runId"))],
  modelRow: row => {
    const value = row && typeof row === "object" ? row as Record<string, unknown> : {};
    return Object.fromEntries(ROUTE_DECISION_MODEL_FIELDS.filter(field => field in value).map(field => [field, value[field]]));
  },
  read: async ({ db }, identity, { params }) => {
    const runId = params.runId ?? "";
    const run = await new PgRunRepository(db).getVisibleRun(identity.spaceId, identity.userId, runId);
    if (!run) throw new HttpError(404, "Run not found");
    const decision = await new PgRouteDecisionRepository(db).getDecision(identity.spaceId, runId);
    if (!decision) throw new HttpError(404, "Route decision not found");
    return decision;
  },
});
