import { optionalString, requiredString, withReadSnapshot, type Queryable } from "../routeUtils/common.js";
import { namedOnly, optionalPointer, personReadEntry, pointerAt, type PersonReadEntry } from "../systemActions/personReadEntry.js";
import { LearningService } from "./service.js";

const objectives = {
  resource: "learning_objective",
  deps: (db: Queryable) => db,
  pointers: (row: unknown) => [pointerAt("learning_objective", row, "id"), ...optionalPointer("project", row, "project_id")],
} satisfies Pick<PersonReadEntry<Queryable>, "resource" | "deps" | "pointers">;

const items = {
  resource: "learning_item",
  deps: objectives.deps,
  pointers: (row: unknown) => [
    pointerAt("learning_item", row),
    ...optionalPointer("project", row, "project_id").map(namedOnly),
    ...optionalPointer("learning_objective", row, "objective_id").map(namedOnly),
    // The Learning item's own gate resolves precisely the version it used.
    namedOnly(pointerAt("knowledge_item", row, "knowledge_item_id")),
  ],
} satisfies Pick<PersonReadEntry<Queryable>, "resource" | "deps" | "pointers">;

export const learningPersonReads = {
  objectives: personReadEntry({
    ...objectives,
    id: "learning.objectives.list",
    url: "/api/v1/learning/objectives",
    read: (db, identity, { query }) => withReadSnapshot(db, tx =>
      new LearningService(tx).listObjectives(identity, { projectId: optionalString(query.project_id) })),
  }),
  projectObjectives: personReadEntry({
    ...objectives,
    id: "projects.learning_objectives",
    url: "/api/v1/projects/:projectId/learning-objectives",
    read: (db, identity, { params }) => withReadSnapshot(db, tx =>
      new LearningService(tx).listObjectives(identity, { projectId: requiredString(params.projectId, "project_id") })),
  }),
  items: personReadEntry({
    ...items,
    id: "learning.items.list",
    url: "/api/v1/learning/items",
    read: (db, identity, { query }) => withReadSnapshot(db, tx =>
      new LearningService(tx).listItems(identity, {
        projectId: optionalString(query.project_id), objectiveId: optionalString(query.objective_id),
      })),
  }),
  projectItems: personReadEntry({
    ...items,
    id: "projects.learning_items",
    url: "/api/v1/projects/:projectId/learning-items",
    read: (db, identity, { params, query }) => withReadSnapshot(db, tx =>
      new LearningService(tx).listItems(identity, {
        projectId: requiredString(params.projectId, "project_id"), objectiveId: optionalString(query.objective_id),
      })),
  }),
};
