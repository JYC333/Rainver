import type { Queryable } from "../routeUtils/common.js";
import { AgentGroupRefusal } from "./hostDispatchErrors.js";

export { mayStartOwnClone } from "../runs/ownCloneAdmission.js";

/**
 * How many clones work at once is the person's choice, not the Agent's: one,
 * unless their own message asks for more or agrees to a proposed split.
 */
export async function assertCloneCountRequested(db: Queryable, input: {
  space_id: string; parent_run_id: string; user_id: string; outstanding: number; quote?: string;
}): Promise<void> {
  if (input.outstanding === 0) return;
  // Loaded on use: its run-context graph reaches back to this module's service.
  const { workspaceClosureRequest } = await import("../projectFolders/workspaceClosureRequest.js");
  if (input.quote && await workspaceClosureRequest(db, {
    space_id: input.space_id, run_id: input.parent_run_id, on_behalf_of_user_id: input.user_id,
  }, input.quote, true)) return;
  throw new AgentGroupRefusal(409, input.quote
    ? "several_clones_quote is not in the person's own messages here. Nothing was started. Wait for the running clone, or propose the split to the person and ask."
    : "A clone you started is still unfinished, and one works at a time unless the person asked for several. Nothing was started. Wait for its result, or propose the split to the person; if they already asked for or agreed to several, pass their exact words as several_clones_quote.",
  { code: "several_clones_not_requested" });
}
