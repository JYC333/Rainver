import { HttpError, type Queryable } from "../routeUtils/common.js";
import { personReadEntry, projectParam } from "../systemActions/personReadEntry.js";
import { ReadingPreferences } from "./readingPreferences.js";

/**
 * Whether the person shows one Project's Reading in their own Reading
 * (`GET /api/v1/spaces/:spaceId/projects/:projectId/reading-preference`): their own opt-in, read only while they can
 * read that Project (`ReadingPreferences.get`, `assertProjectReadable`), no Project content and no Source content.
 * Attributed to the Project its path names, as the read verified it (`projectParam`).
 */
export const readingPreferencePersonRead = personReadEntry({
  id: "reading.preference", resource: "project", url: "/api/v1/spaces/:spaceId/projects/:projectId/reading-preference",
  deps: (db: Queryable) => new ReadingPreferences(db),
  pointers: (_row, input) => [projectParam(input)],
  read: async (preferences, identity, { params }) => {
    // The route's own refusal for a Space other than the one the identity was resolved in.
    if (params.spaceId !== identity.spaceId) throw new HttpError(404, "Space not found");
    return preferences.get(identity, params.projectId ?? "");
  },
});
