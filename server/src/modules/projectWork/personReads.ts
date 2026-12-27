import { requiredString, type Queryable } from "../routeUtils/common.js";
import { personReadEntry, pointersOf, projectParam } from "../systemActions/personReadEntry.js";
import { getProjectBoard, getProjectMovingCards, getProjectTasksAhead } from "./boardReadModel.js";

export const projectWorkPersonReads = {
  board: personReadEntry({
    id: "projects.board", resource: "project", url: "/api/v1/projects/:projectId/board",
    // The Project (the pulse and ahead views have no `project`; their path names it) and every card's Task.
    pointers: (row, input) => [projectParam(input), ...pointersOf("task", row, "cards")],
    deps: (db: Queryable) => db,
    read: (db, identity, { params, query }) => {
      const projectId = requiredString(params.projectId, "project_id");
      if (query.view === "ahead") return getProjectTasksAhead(db, identity, projectId, query);
      return (query.view === "pulse" ? getProjectMovingCards : getProjectBoard)(db, identity, projectId);
    },
  }),
};
