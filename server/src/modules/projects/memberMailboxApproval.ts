import type {ProposalApplierRegistry} from "../proposals/applierRegistry.js";
import {OperationError} from "../systemActions/operations/errors.js";

/**
 * Joining a Project no longer waits for mailbox owners (ADR 0039 §2): a Project-wide Gmail read grant reaches only the
 * audience its owner named, so an invitation is decided on its own. Cards of this type from before (superseded by
 * migration 0051) are never applied: the invitation is sent again instead.
 */
export function registerProjectMemberMailboxApproval(registry: ProposalApplierRegistry): void {
  registry.register("project_member_mailbox_approval", async () => {
    throw new OperationError("operation_conflict", 409, false, "projects");
  });
}
