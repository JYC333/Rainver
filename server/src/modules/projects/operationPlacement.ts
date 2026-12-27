import type { OperationActor } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { OperationError } from "../systemActions/operations/errors.js";
import { assertProjectWriter, assertProjectWriterForMutation, lockActiveProjectForMutation, ProjectArchivedMutationError } from "./access.js";

/** Locks the Project an operation changes; an archived one is that operation's conflict, in the operation's own domain. */
export async function lockActiveProjectForOperation(db: Queryable, spaceId: string, projectId: string, domain?: string): Promise<void> {
  try {
    await lockActiveProjectForMutation(db, spaceId, projectId);
  } catch (error) {
    if (error instanceof ProjectArchivedMutationError) throw new OperationError("operation_conflict", 409, false, domain);
    throw error;
  }
}

/** The Project a person places something in: one they may write to, read again once it is locked. Nothing without one. */
export async function lockProjectPlacement(db: Queryable, actor: OperationActor, projectId: string | null | undefined, domain: string): Promise<void> {
  if (!projectId) return;
  await assertProjectWriter(db, actor.space_id, projectId, actor.on_behalf_of_user_id!, { allowArchived: true });
  await lockActiveProjectForOperation(db, actor.space_id, projectId, domain);
  await assertProjectWriterForMutation(db, actor.space_id, projectId, actor.on_behalf_of_user_id!);
}
