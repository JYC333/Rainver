import { HttpError, type Queryable } from "../routeUtils/common.js";
import { personReadEntry, projectParam } from "../systemActions/personReadEntry.js";
import { ProjectResearchRepository } from "./repository.js";

/**
 * A Project's research screening criteria (`GET /api/v1/projects/:projectId/research/screening-criteria`): the
 * Project's own keywords, date range, allowed outlets, required evidence fields and domain criteria its active Source
 * profiles declare — read only while the person can read that Project (`getScreeningCriteria`, `assertProjectReadable`),
 * no Source content. Attributed to the Project its path names, as the read verified it (`projectParam`).
 *
 * The id is the path segment as the router decoded it, never trimmed, as the route always read it: a Project id with
 * spaces around it (`%20…%20`) or spaces alone names no Project (404); only a missing or empty one is refused (422).
 * A read that succeeds therefore named an id without surrounding space, the one `projectParam` points to.
 */
export const screeningCriteriaPersonRead = personReadEntry({
  id: "research.screening_criteria", resource: "project", url: "/api/v1/projects/:projectId/research/screening-criteria",
  deps: (db: Queryable) => new ProjectResearchRepository(db),
  pointers: (_row, input) => [projectParam(input)],
  read: (repository, identity, { params }) => {
    if (!params.projectId) throw new HttpError(422, "projectId is required");
    return repository.getScreeningCriteria(identity, params.projectId);
  },
});
