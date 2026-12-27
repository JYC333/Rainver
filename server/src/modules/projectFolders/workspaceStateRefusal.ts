import { discardRecovery } from "./workspaceDiscard.js";
import { OperationRefusal } from "../systemActions/operations/errors.js";

export const recovery:Record<string,string>={
 ...discardRecovery,
 revision_moved:'Read workspace.change.get and use its current revision for the same authorized intent; do not replay a stale write.',
 change_closed:'Read workspace.change.get; this saved change does not accept this action in its current state.',
 request_pending:'Wait for the pending operation, then read workspace.change.get before deciding another action.',
 workspace_blocked:'Preserve the saved work and ask the workspace owner to inspect its blocked or retired state.',
 checkpoint_blocked:'Preserve the files; the workspace owner must inspect the blocked checkpoint before integration.',
 integration_not_retryable:'Read workspace.change.get; retry requires a failed integration on a blocked change.',
 integration_active:'Wait for the integration to settle, then read workspace.change.get.',
 run_active:'Wait for the Run to finish, or obtain explicit cancellation authorization and confirm it has stopped.',
 run_waiting_for_review:'A Run using these saved changes is waiting for review. Open its Run decision in the conversation before trying to merge again.',
 integration_system_verifies:'Once workspace.change.get reports prepared, finish this Run. The system verifies the prepared version with the declared commands and publishes it.',
 cleanup_not_retryable:'Read workspace.change.get; this generation has no blocked cleanup request to retry.',
 checkpoint_pending:'Wait for checkpoint recovery to settle; preserve the files.',
 action_not_authorized:'This visible change is outside this action\'s authority. Do not try another id or broaden workspace access.',
 coordinator_required:'Save with checkpoint; the coordinator handles publication and closure of this batch.',
 review_required:'Review the exact saved source and the person\'s applicable closure instruction before requesting abandonment.',
 native_agent_required:'This explicit completion action requires an active Agent on a native-integration Host.',
};

export function workspaceStateRefusal(blocker:string){
 return new OperationRefusal(409,'workspaces',recovery[blocker]??'Read workspace.change.get before deciding the next action.',{code:blocker,recovery_action:'workspace.change.get'});
}
