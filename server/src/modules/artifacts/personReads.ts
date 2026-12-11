import { HttpError, type Queryable } from "../routeUtils/common.js";
import type { ServerConfig } from "../../config.js";
import { pointerAt, personReadEntry, type PersonReadInput } from "../systemActions/personReadEntry.js";
import { artifactModel } from "./artifactModelProjection.js";
import { ArtifactValidationError, PgArtifactRepository } from "./repository.js";

type Reader = Pick<PgArtifactRepository, "listVisible" | "getVisible">;

function deps(db: Queryable, config?: ServerConfig): Reader {
  if (!config) throw new Error("Artifact reads require the server configuration");
  return new PgArtifactRepository(db, config);
}

function intQuery(value: string | undefined, fallback: number): number | null {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

/** The list route's filters, refused exactly as the route refuses them. */
function listFilters(q: PersonReadInput["query"]) {
  const limit = intQuery(q.limit, 50);
  const offset = intQuery(q.offset, 0);
  if (limit === null || limit < 0 || limit > 200) throw new HttpError(422, "limit must be between 0 and 200");
  if (offset === null || offset < 0) throw new HttpError(422, "offset must be non-negative");
  return {
    artifactType: q.artifact_type ?? null,
    runId: q.run_id ?? null,
    projectId: q.project_id ?? null,
    projectFolderId: q.project_folder_id ?? null,
    includeSystemArchives: q.include_system_archives === "true",
    documentsOnly: q.documents_only === "true",
    limit,
    offset,
  };
}

/** An Artifact row's model channel: a post-processing Artifact with its writing Run's closure (`artifactModel`). */
const model = artifactModel(row => row.id, row => [pointerAt("artifact", row)]);

export const artifactPersonReads = {
  list: personReadEntry({
    id: "artifacts.list", resource: "artifact", limitQuery: true, sourceGatedPage: true, url: "/api/v1/artifacts", deps, ...model,
    read: async (repository, identity, { query }) => {
      try {
        return await repository.listVisible(identity.spaceId, identity.userId, listFilters(query));
      } catch (error) {
        if (error instanceof ArtifactValidationError) throw new HttpError(error.statusCode, error.message);
        throw error;
      }
    },
  }),
  get: personReadEntry({
    id: "artifacts.get", resource: "artifact", url: "/api/v1/artifacts/:artifactId", deps, recordsReads: true, ...model,
    read: async (repository, identity, { params, query, redisplay }) => {
      const artifact = await repository.getVisible(
        identity.spaceId, identity.userId, params.artifactId ?? "", true, query.project_folder_id ?? null, !redisplay,
      );
      if (!artifact) throw new HttpError(404, "Artifact not found");
      return artifact;
    },
  }),
};
