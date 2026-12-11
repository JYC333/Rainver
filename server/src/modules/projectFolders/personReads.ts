import type { ServerConfig } from "../../config.js";
import { HttpError, parsePage, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { namedOnly, personReadEntry, pointerAt, type PersonReadInput } from "../systemActions/personReadEntry.js";
import { PgProjectFolderRepository } from "./repository.js";

type FolderReads = Pick<PgProjectFolderRepository, "list" | "get">;

/**
 * What the model receives of a Project Folder: which Folder it is, its Project, its kind and status enums and whether it
 * is the Project's primary Folder. Never its name or description (free text its writer chose), repository URL (a pasted
 * URL may embed credentials), default branch, metadata, the Locations, Hosts or paths it is checked out at, or any file.
 * The browser keeps its whole DTO; the person's card re-reads it as they may see it.
 */
const PROJECT_FOLDER_MODEL_FIELDS = ["id", "project_id", "kind", "status", "is_primary"] as const;

function projectFolderModelRow(row: unknown): unknown {
  const value = row && typeof row === "object" ? row as Record<string, unknown> : {};
  return Object.fromEntries(PROJECT_FOLDER_MODEL_FIELDS.filter(field => field in value).map(field => [field, value[field]]));
}

/**
 * A Folder row is attributed to the Folder itself — the notice root, judged by the Folder's own read gate
 * (`projectFolderReadAccessSql`), never by its Project's — with the Project it belongs to named beside it.
 */
const folderPointers = (row: unknown) => [pointerAt("project_folder", row), namedOnly(pointerAt("project", row, "project_id"))];

/** The route's path ids exactly as the router decoded them: present or refused, never trimmed. */
function pathId(input: PersonReadInput, name: "projectId" | "folderId"): string {
  const id = input.params[name];
  if (!id) throw new HttpError(422, `${name} is required`);
  return id;
}

function folderPage(repository: FolderReads, identity: SpaceUserIdentity, input: PersonReadInput, order: "updated" | "stable") {
  const page = parsePage(input.query);
  return repository.list(identity, pathId(input, "projectId"), {
    status: input.query.status ?? null, limit: page.limit, offset: page.offset, order,
  });
}

function deps(db: Queryable, config?: ServerConfig): FolderReads {
  if (!config) throw new Error("Project Folder reads require the server configuration");
  return new PgProjectFolderRepository(db, config);
}

/**
 * A Project's Folders (`GET /api/v1/projects/:projectId/folders`, `…/folders/:folderId`), read through the Folder
 * read gate the Project page uses: the same SQL, page, order (primary first, then most recently updated) and
 * refusals. A Folder carries no Source content; the model receives `PROJECT_FOLDER_MODEL_FIELDS` of each, its page
 * ordered by them (`modelPage`). The release judges each delivered Folder again through its gate, its Project and the
 * Folder held, and so does a continuation (`readableProjectFolders`).
 */
export const projectFolderPersonReads = {
  list: personReadEntry<FolderReads>({
    id: "projects.folders", resource: "project_folder", url: "/api/v1/projects/:projectId/folders",
    deps, limitQuery: true, pointers: folderPointers, modelRow: projectFolderModelRow,
    read: (repository, identity, input) => folderPage(repository, identity, input, "updated"),
    // The same Folders, page window and total, ordered by what every row gives the model — primary first, then by id
    // — never by the update time it is not given: an edit to a Folder's hidden name, description or URL never
    // chooses which Folder is on the model's page.
    modelPage: async (repository, identity, input) => ({ page: await folderPage(repository, identity, input, "stable"), skipped: 0 }),
  }),
  get: personReadEntry<FolderReads>({
    id: "projects.folder", resource: "project_folder", url: "/api/v1/projects/:projectId/folders/:folderId",
    deps, pointers: folderPointers, modelRow: projectFolderModelRow,
    read: async (repository, identity, input) => {
      const folder = await repository.get(identity, pathId(input, "projectId"), pathId(input, "folderId"));
      if (!folder) throw new HttpError(404, "Project Folder not found");
      return folder;
    },
  }),
};
