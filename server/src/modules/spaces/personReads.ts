import { HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { namedOnly, optionalPointer, personReadEntry, pointerAt, type PersonReadInput } from "../systemActions/personReadEntry.js";
import { PgSpaceRepository, type SpaceFailure, type SpaceRepository } from "./repository.js";

const repository = (db: Queryable) => new PgSpaceRepository(db);
const spacePointer = (_row: unknown, input: PersonReadInput) => pointerAt("space", input.params, "spaceId");

function boundSpace(identity: SpaceUserIdentity, input: PersonReadInput): string {
  const space = input.params.spaceId ?? "";
  if (space !== identity.spaceId) throw new HttpError(403, "Not a member of this space");
  return space;
}

async function body<T>(result: Promise<T | SpaceFailure>): Promise<T> {
  const value = await result;
  if (value && typeof value === "object" && "statusCode" in value) {
    throw new HttpError(value.statusCode as number, (value as SpaceFailure).detail);
  }
  return value as T;
}

/** Browser routes preserve their session/auth repository seam; model reads use the transaction's repository. */
export const spacePersonReads = {
  members: personReadEntry<SpaceRepository>({
    id: "spaces.members", resource: "user", url: "/api/v1/spaces/:spaceId/members", deps: repository,
    pointers: (row, input) => [spacePointer(row, input), pointerAt("user", row, "user_id")],
    read: (spaces, identity, input) => body(spaces.listMembers(identity.userId, boundSpace(identity, input))),
  }),
  snapshotDefaults: personReadEntry<SpaceRepository>({
    id: "spaces.snapshot_defaults", resource: "space", url: "/api/v1/spaces/:spaceId/snapshot-defaults", deps: repository,
    pointers: (row, input) => [spacePointer(row, input)],
    read: (spaces, identity, input) => body(spaces.getSnapshotDefaults(identity.userId, boundSpace(identity, input))),
  }),
  contentEgress: personReadEntry<SpaceRepository>({
    id: "spaces.content_egress", resource: "space", url: "/api/v1/spaces/:spaceId/content-egress", deps: repository,
    pointers: (row, input) => [spacePointer(row, input)],
    read: (spaces, identity, input) => body(spaces.getContentEgressSetting(identity.userId, boundSpace(identity, input))),
  }),
};
import { PgAuthRepository, type AuthRepository } from "../auth/identity.js";

export const spaceDetailPersonRead = personReadEntry<Pick<AuthRepository, "getSpaceForUser">>({
  id: "spaces.get", resource: "space", url: "/api/v1/spaces/:spaceId",
  deps: db => new PgAuthRepository(db),
  pointers: row => [pointerAt("space", row), ...optionalPointer("user", row, "created_by_user_id").map(namedOnly)],
  read: async (auth, identity, input) => {
    const space = await body(auth.getSpaceForUser(identity.userId, boundSpace(identity, input)));
    if (!space) throw new HttpError(404, "Space not found");
    return space;
  },
});
