import type { GateClosure } from "../files/index.js";
import { HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { contentResourceDefinition } from "./contentAccessRegistry.js";
import type { ContentAccessLevel, ContentVisibility } from "./contentAccessTypes.js";

/** What a change of who may read a thing asks for. */
export interface ContentPolicyUpdate {
  visibility: ContentVisibility;
  access_level: ContentAccessLevel;
  project_id: string | null;
  grants: readonly { user_id: string; access_level: ContentAccessLevel }[];
}

/**
 * What the owner of a content type adds to the rules of its own row, for the
 * rows it covers. For any other row each method answers as if there were no
 * guard. It asks for the person alone, whatever oversight they hold, and never
 * `contentDecisionFromDb`, which asks it.
 */
export interface ContentPolicyGuard {
  resourceType: string;
  /** The actions that give covered rows to an Agent's model, as `agent_data_read_logs` names them: a Run that one of them answered consumed the row. */
  releasedBy: readonly string[];
  /** Whether the person may read what the row belongs to. */
  readable(db: Queryable, identity: SpaceUserIdentity, id: string): Promise<boolean>;
  /** Whether the person may also change who reads the row. */
  manageable(db: Queryable, identity: SpaceUserIdentity, id: string): Promise<boolean>;
  /**
   * True: a covered row, which the person may manage; it and everything the
   * answer rests on are locked for the transaction, the person and their
   * membership included. False: not a covered row, and nothing is locked.
   * Throws 404 for a covered row the person may not manage. A covered row lies
   * behind the file of its document, so what the caller needs from ahead of it
   * is locked `together`, when this transaction does not hold the row yet.
   */
  lockForUpdate(tx: Queryable, identity: SpaceUserIdentity, id: string, together?: () => Promise<GateClosure>): Promise<boolean>;
  /** Refuses (422) an update that a covered row does not allow. The row is locked. */
  checkUpdate(tx: Queryable, identity: SpaceUserIdentity, id: string, update: ContentPolicyUpdate): Promise<void>;
}

const guards = new Map<string, { owner: string; guard: ContentPolicyGuard }>();

/** From the owning module's init path; registering again replaces its own. */
export function registerContentPolicyGuard(owner: string, guard: ContentPolicyGuard): void {
  const existing = guards.get(guard.resourceType);
  if (existing && existing.owner !== owner) throw new Error(`The policy of ${guard.resourceType} is already guarded by ${existing.owner}`);
  guards.set(guard.resourceType, { owner, guard });
}

/** Test-only. */
export const __resetContentPolicyGuardsForTests = (): void => guards.clear();

const notFound = (): never => { throw new HttpError(404, "Content not found"); };

/** Null for a type without a guard. One that needs a guard nobody registered lets nobody through. */
export function contentPolicyGuard(resourceType: string): ContentPolicyGuard | null {
  const registered = guards.get(resourceType)?.guard;
  if (registered || !contentResourceDefinition(resourceType)?.guarded) return registered ?? null;
  return {
    resourceType,
    releasedBy: [],
    readable: async () => false,
    manageable: async () => false,
    lockForUpdate: async () => notFound(),
    checkUpdate: async () => notFound(),
  };
}
