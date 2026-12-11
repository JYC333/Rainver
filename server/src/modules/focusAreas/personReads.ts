import { HttpError, intQuery, optionalString, withReadSnapshot, type Queryable } from "../routeUtils/common.js";
import { personReadEntry, pointerAt, pointersOf, type PersonReadInput } from "../systemActions/personReadEntry.js";
import { FOCUS_AREA_CONTENTS_PAGE_SIZE, FocusAreaService, type FocusAreaContents } from "./service.js";

const url = "/api/v1/focus-areas";
const deps = (db: Queryable) => new FocusAreaService(db);

function contentsQuery({ query }: PersonReadInput) {
  const limit = intQuery(query.limit, FOCUS_AREA_CONTENTS_PAGE_SIZE);
  if (limit === null) throw new HttpError(422, "limit must be an integer");
  return {
    projectsCursor: optionalString(query.projects_cursor) ?? undefined,
    objectsCursor: optionalString(query.objects_cursor) ?? undefined,
    limit,
  };
}

/** Called only after the shared contents read and the model's Space gate succeed. */
export function focusAreaModelObjects(
  db: Queryable, identity: { spaceId: string; userId: string }, input: PersonReadInput,
  canRelease: (rows: FocusAreaContents["objects"]) => Promise<readonly boolean[]>,
) {
  return new FocusAreaService(db).modelObjects(identity, input.params.focusAreaId ?? "", contentsQuery(input), canRelease);
}

export const focusAreaPersonReads = {
  list: personReadEntry({
    id: "focus_areas.list", resource: "focus_area", url, deps,
    read: (service, identity, { query }) =>
      service.list(identity, optionalString(query.include_archived) === "true"),
  }),
  get: personReadEntry({
    id: "focus_areas.get", resource: "focus_area", url: `${url}/:focusAreaId`, deps,
    read: (service, identity, { params }) => service.get(identity, params.focusAreaId ?? ""),
  }),
  contents: personReadEntry({
    id: "focus_areas.contents", resource: "focus_area", url: `${url}/:focusAreaId/contents`,
    deps: (db: Queryable) => db,
    limitQuery: true, pagedArrays: ["projects", "objects"],
    pointers: (row, { params }) => [
      pointerAt("focus_area", params, "focusAreaId"),
      ...pointersOf("project", row, "projects"),
      ...pointersOf("space_object", row, "objects"),
    ],
    read: (db, identity, input) => withReadSnapshot(db, tx =>
      new FocusAreaService(tx).contents(identity, input.params.focusAreaId ?? "", contentsQuery(input))),
  }),
};
