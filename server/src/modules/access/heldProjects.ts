import { HttpError, type Queryable } from "../routeUtils/common.js";

/**
 * Projects a transaction share-locked first, before a lock that some Project
 * writer takes after the Project (the Delivery gate's Run: Project archive takes
 * the Project `FOR UPDATE`, then cancels its workflow Runs). While a set is held
 * on `db`, every Project lock taken through `lockProjectAudience`,
 * `assertProjectReadableLocked` or a caller's `assertProjectHeld` must be in it:
 * a Project outside it is drift, refused with 409 before it is locked, never a
 * Project lock taken after the Run. Bound to this exact `Queryable`.
 */
const heldProjects = new WeakMap<object, ReadonlySet<string>>();

export function holdProjects(db: Queryable, projectIds: readonly string[]): () => void {
  if (heldProjects.has(db)) throw new Error("A held Project set is already open on this transaction");
  heldProjects.set(db, new Set(projectIds));
  return () => { heldProjects.delete(db); };
}

export function assertProjectHeld(db: Queryable, projectId: string): void {
  const held = heldProjects.get(db);
  if (held && !held.has(projectId)) {
    throw new HttpError(409, "Project authority changed; read again", { code: "held_project_changed" });
  }
}
